import { createEditorCompletionCachePool } from "@/lib/metadata/editorCompletionCache";
import { connectionSupportsDatabaseUserAdmin } from "@/lib/database/databaseUserAdmin";
import { createBrowserFilePicker } from "@/lib/common/browserFilePicker";
import { defineStore } from "pinia";
import { sidebarNavigationSettings } from "@/lib/sidebar/sidebarNavigationPreferences";
import { cancelSchemaDiffTasksForConnection } from "@/lib/schema/schemaDiffCancellation";
import type { SqlFilePreview } from "@/lib/backend/api";
import { uuid } from "@/lib/common/utils";
import { containsHan, orderedSubsequenceSpan, pinyinFirstLetters } from "@/lib/common/pinyin";
import { ref, computed, watch, markRaw, reactive, toRaw } from "vue";
import { DEFAULT_QUERY_TIMEOUT_SECS, normalizeIdleDisconnectSecs, normalizeKeepaliveIntervalSecs, normalizeManualTransactionTimeoutSecs, normalizeWriteTimeoutSecs } from "@/lib/connection/timeoutLimits";
import { gaussdbConnectionMode } from "@/lib/database/jdbcDialect";
import { exactOracleTriggerMetadata, exactOracleTriggerNodeMetadata, oracleTriggerIdentityKey, oracleTriggerReadOptions, oracleTriggerObjectReadOptions } from "@/lib/database/oracleTriggerIdentity";
import { nativeJobAdminEngine, nativeJobAdminSelectionKey, nativeJobSelectionMatchesPage, nativeJobSummaryMatchesPage, type NativeJobAdminSelection } from "@/lib/database/nativeJobAdmin";
import { supportsSchemaIndexManagement } from "@/lib/database/databaseObjectCapabilities";
import { pagesTablePartitionsWithRootPage, loadsChildTablesOnDemand } from "@/lib/database/databaseFeatureSupport";
import { notifyComponentUpdatesChanged } from "@/lib/updates/componentUpdateEvents";
import type {
  ColumnInfo,
  CompletionAssistantCandidate,
  CompletionAssistantMatchMode,
  CompletionAssistantObjectKind,
  CompletionAssistantRequest,
  CompletionAssistantResponse,
  ConnectionConfig,
  ConnectionIdleClosedEvent,
  ConnectionLivenessMessage,
  DatabaseType,
  DatabaseConnectionInfo,
  DatabaseStorageInfo,
  SqlServerCompletionContext,
  CatalogInfo,
  ForeignKeyInfo,
  ObjectInfo,
  ObjectStatistics,
  SchemaInfo,
  SidebarLayout,
  TableNameFilter,
  TableInfo,
  TreeNode,
  TreeNodeType,
  TriggerInfo,
  VectorCollectionMeta,
} from "@/types/database";
import {
  inheritNaturalTreeNodeOrder,
  hasExplicitTreeLayoutOrder,
  isPinnedKeyPresent,
  migrateLegacyPinnedTreeNodeOrder,
  normalizePinnedTreeNodeOrder,
  orderItemsByPinnedTreeNodeOrder,
  parseTreeNodePinKey,
  pinnedTreeNodeIdentityMatches,
  pinnedTreeNodeOrderKeyMatchesNode,
  removePinnedTreeNodesFromOrder,
  reorderPinnedTreeNodeOrder,
  replacePinnedTreeNodeInOrder,
  syncPinnedTreeNodeStateInPlace,
  treeNodePinIdentity,
  treeNodePinKey,
  type PinnedTreeNodeIdentity,
  type PinnedTreeNodeIdentityCanonicalizer,
} from "@/lib/app/pinnedItems";
import {
  reconcileLayout,
  buildTreeNodesFromLayout,
  emptyLayout,
  appendConnectionToLayout,
  removeConnectionFromSidebarLayout,
  restoreSidebarLayoutDeletion,
  findConnectionLocation,
  createGroup as createGroupOp,
  renameGroup as renameGroupOp,
  deleteGroups as deleteGroupsOp,
  connectionIdsInGroups as connectionIdsInGroupsOp,
  toggleGroupCollapsed as toggleGroupCollapsedOp,
  expandGroups as expandGroupsOp,
  collapseAllGroups as collapseAllGroupsOp,
  moveConnectionToGroup as moveConnectionToGroupOp,
  mergeSidebarLayout,
  reorderEntry as reorderEntryOp,
  reorderEntries as reorderEntriesOp,
  buildConnectionGroupPathMap,
  connectionGroupDestinationRows,
  connectionGroupIdForSelection,
  connectionSidebarSearchAliases,
  findEntryParentGroupId,
  type DropPosition,
  type ReorderEntriesOptions,
} from "@/lib/sidebar/sidebarLayout";
import {
  applyTableVGroupsToChildren,
  databaseVGroupMembers,
  moveDatabaseVGroupMember,
  type DatabaseVGroupPlacement,
  isDatabaseVGroupContainer,
  resolveDatabaseVGroupScope,
  collectTableTreeNames,
  createTableVGroup as createTableVGroupOp,
  deleteTableVGroups as deleteTableVGroupsOp,
  emptyTableVGroupLayout,
  findTableVGroupContainerNode,
  hasTableTreeLoadMore,
  hasTableVGroupEntries,
  isTableVGroupContainerNode,
  missingTableVGroupMemberNames,
  moveTableToVGroup as moveTableToVGroupOp,
  normalizeTableVGroupLayout as normalizeTableVGroupLayoutOp,
  pruneTableVGroupMembers as pruneTableVGroupMembersOp,
  reorderTableVGroupEntry as reorderTableVGroupEntryOp,
  renameTableVGroup as renameTableVGroupOp,
  resolveTableVGroupScopeFromNode,
  setTableVGroupsEnabled as setTableVGroupsEnabledOp,
  stripTableVGroupsFromChildren,
  tableVGroupKindOfContainerNode,
  tableVGroupPathForTable as tableVGroupPathForTableOp,
  tableVGroupScopeKey,
  toggleTableVGroupCollapsed as toggleTableVGroupCollapsedOp,
  type TableVGroupDropPosition,
  type TableVGroupLayout,
  type TableVGroupScope,
} from "@/lib/table/tableVGroup";
import { isTreeGroupNodeType } from "@/lib/sidebar/treeNodeGroup";
import { parseRelationalNavigationSelections, relationalNavigationContainerKey, resolveRelationalNavigationSelection, type RelationalNavigationContainer, type RelationalNavigationSelection } from "@/lib/sidebar/relationalNavigationScope";
import { projectRelationalNavigationGroups, type RelationalNavigationSource } from "@/lib/sidebar/relationalNavigationTree";
import { createRelationalNavigationQueue } from "@/lib/sidebar/relationalNavigationQueue";
import { databaseManifestEntry } from "@/lib/database/databaseDriverManifest";
import {
  buildConnectionConfigBundle,
  parseConnectionConfigObject,
  prepareConnectionConfigImport,
  selectConnectionConfigBundle,
  scrubConnectionForPlaintextExport,
  scrubTunnelProfileForPlaintextExport,
  snapshotConnectionsForExport,
  type ConnectionConfigBundle,
  type ConnectionExportProtection,
} from "@/lib/connection/connectionConfigTransfer";
import type { SqlCompletionColumn, SqlCompletionForeignKey, SqlCompletionObject, SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import { oracleCompletionTableIdentity, usesOracleCurrentSchemaCompletion, isOracleCompletionDatabase, oracleCompletionTablesForScope, type OracleCompletionTableScope } from "@/lib/sql/oracleCompletionSession";
import { mergeSqlObjectNavigationType, sqlObjectNavigationTypeFromTableType } from "@/lib/sql/sqlNavigation";
import * as api from "@/lib/backend/api";
import { formatError, normalizeBackendError } from "@/lib/backend/errorUtils";
import { nativeJobRefKey, type NativeJobRef } from "@/lib/database/nativeJobs";
import { nativeJobObjectNode, oracleDatabaseLinkGroup, oracleSchemaJobGroups, oracleSharedObjects } from "@/lib/sidebar/oracleScopedNavigation";
import { oracleDatabaseLinksFromResult, oracleDatabaseLinksSql, supportsOracleDatabaseLinks, type OracleDatabaseLinkScope } from "@/lib/database/oracleDatabaseLinks";
import { directoryNavigationError } from "@/lib/sidebar/oracleObjectNavigation";
import { isTauriRuntime } from "@/lib/backend/tauriRuntime";
import { shouldStartSidebarLayoutAutoSync } from "@/lib/sidebar/sidebarLayoutAutoSync";
import { useTunnelProfileStore } from "@/stores/tunnelProfileStore";
import { connectionIsDorisFamilyCatalogCapable, isInternalDorisCatalog, isSchemaAware, normalizeSidebarObjectKind, schemaNodeHasLoadableName, shouldShowDorisCatalogTree, sidebarObjectKindsForDatabase, supportsPackageMemberExpansion, usesTreeSchemaMode } from "@/lib/database/databaseCapabilities";
import { canClearDefaultDatabase, resolveDefaultDatabase } from "@/lib/database/defaultDatabase";
import { invalidateSchemaOptionsCache, supersedeSchemaOptionsRequests } from "@/lib/database/schemaOptionsCache";
import {
  connectionDatabaseMetadataSchema,
  connectionObjectTreeNodeSchema,
  connectionObjectTreeQuerySchema,
  connectionShouldDiscoverJdbcSchemas,
  connectionShouldLoadIdentifierQuote,
  connectionUsesConnectionRootSchemaMode,
  connectionUsesDatabaseObjectTreeMode,
  effectiveDatabaseTypeForConnection,
  gaussdbIdentifierQuoteOverride,
  objectListSchemaForConnection,
} from "@/lib/database/jdbcDialect";
import { buildDatabaseTreeNodes, buildDuckDbConnectionTreeNodes, compareSidebarNames, sortSidebarDatabases, sortSidebarNames, shouldIncludeDefaultDatabaseNode } from "@/lib/database/databaseTree";
import { createPagedTreeList, newPagedTreeNodeIds, projectPagedTreeList, revealPagedTreeList, showMorePagedTreeList, type PagedTreeList } from "@/lib/sidebar/pagedTreeList";
import { createSidebarLabelMatcher, type SidebarSearchMatcherOptions } from "@/lib/sidebar/sidebarSearch";
import { spannerDisplayDatabase, spannerSchemaDisplayName } from "@/lib/connection/spannerResourcePath";
import { buildSqlServerDatabaseTreeNodes } from "@/lib/database/sqlServerTree";
import { collapseExpandedTreeNodes, collapseSubtreeDescendants } from "@/lib/sidebar/sidebarTreeCollapse";
import { buildSidebarIndexedTableNodes, findNodePathByIdentity, nodeMatchesRegexScopeIdentity, type SidebarRegexScopeIdentity } from "@/lib/sidebar/sidebarSearchTree";
import { createSidebarTableCommentUpdates, patchSidebarTableComments, patchSidebarTableCommentIndex, type SidebarTableCommentUpdate } from "@/lib/sidebar/sidebarTableCommentUpdates";
import { createSidebarActionTarget, findSidebarActionTarget } from "@/lib/sidebar/sidebarActionTarget";
import { sidebarIndexedObjectGroupTypes } from "@/lib/sidebar/sidebarGlobalSearchIndex";
import { invalidateSidebarTableSearchBuild, loadOrBuildSidebarTableSearchIndex } from "@/lib/sidebar/sidebarTableSearchIndex";
import { findDatabaseTreeNode } from "@/lib/sidebar/treeRefreshTarget";
import { isTableDetailGroupNode, simpleModeEmptyShellNeedsConfirmedLoad, treeNodeLoadedChildrenContentPresent } from "@/lib/sidebar/treeLoadedChildrenMarker";
import { shouldMarkDisconnected } from "@/lib/connection/connectionHealth";
import { notifyConnectionStateChanged } from "@/lib/connection/connectionStateEvents";
import { connectionAttemptOriginalErrorMessage, connectionAttemptTimeoutMessage, connectionAttemptTimeoutMs } from "@/lib/connection/connectionAttemptTimeout";
import { loadTimeoutInheritanceBackup, saveTimeoutInheritanceBackup } from "@/lib/connection/timeoutInheritanceBackup";
import { migrateSqlServerLegacyCompatibilityConfig, requiresSqlServerLegacyCompatibilityComponent, SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_KEY } from "@/lib/connection/sqlServerLegacyCompatibility";
import { sqlServerUsesWindowsAuthentication } from "@/lib/connection/sqlServerAuthentication";
import { gaussdbMTypeDisplayName } from "@/lib/table/postgresDataTypeHelp";
import { displayColumnDataType } from "@/lib/database/postgresTypeDisplay";
import { deleteTabResultSnapshotsForOwner } from "@/lib/tabs/tabResultCache";
import { deletedConnectionTabKeepMode } from "@/lib/tabs/deletedConnectionTabs";
import { disposeSqlServerActivityTracesForConnection, hasSqlServerActivityTraceForConnection } from "@/lib/sqlserver/sqlServerActivityTraceRuntime";
import {
  connectionUsesVisibleSchemaFilter,
  filterDatabaseNamesForConnection,
  filterSchemaNamesForConnection,
  filterSchemaNamesForVisiblePicker,
  filterVisibleDatabaseNames,
  isDraftVisibleSchemasConnectionId,
  isSystemSchemaName,
  migrateSchemaVisibility,
  normalizeVisibleDatabaseSelection,
  schemaVisibilityDatabaseKey,
  schemaVisibilityNeedsMigration,
  schemaVisibilityOverrides,
  visibleDatabasePatternsAreEnabled,
} from "@/lib/database/visibleDatabases";
import {
  buildObjectGroupPlaceholderNodes,
  buildGroupedObjectTreeNodes,
  buildSimpleObjectTreeNodes,
  buildTableTreeNodes,
  appendTableTreeLoadMoreNode,
  expandCachedObjectBrowserNodes,
  filterSimpleSidebarSupplementalObjects,
  mergeTableInfosIntoObjects,
  mergeTableTreePageChildren,
  objectGroupRefreshParentId,
  partitionPageTables,
  objectTypesForGroupNode,
  tablePartitionGroups,
  syncTablePartitionGroups,
  withoutTableTreeLoadMoreNodes,
  tablePageRowAnchorKey,
  type TableTreeLoadMoreParent,
  type DatabaseObjectTreeKind,
} from "@/lib/table/tableTree";
import { hasTreeNodeDatabaseContext, normalizeCataloglessDatabaseNodes, treeNodeSchemaCachePrefix } from "@/lib/sidebar/treeNodeContext";
import { decodeSchemaTreeCache, decodeTableSearchIndexManifest, encodeSchemaTreeCache, encodeTableSearchIndexManifest, SCHEMA_TREE_CACHE_TTL_MS, type TableSearchIndexManifestEntry } from "@/lib/metadata/schemaTreeCache";
import { invalidateQuickOpenMetadataCache, quickOpenMetadataCacheKey } from "@/lib/quickOpen/quickOpenMetadataCache";
import { sortSidebarTreeChildrenByNameKeepingTableVGroups, sortSidebarTreeChildrenForParent } from "@/lib/sidebar/sidebarNodeOrdering";
import { supportsMysqlTablePartitions } from "@/lib/database/mysqlBrowserLoading";
import { getTableMetadataCapabilities } from "@/lib/table/tableMetadataCapabilities";
import { getTableStructureCapabilities } from "@/lib/table/tableStructureCapabilities";
import { mergeRedisCommandDocumentation, parseRedisCommandCatalog, parseRedisCommandDocumentation, type RedisCommandDocumentation } from "@/lib/redis/redisCommandDocs";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import { decorateDatabaseSavedSqlTreeNodes, indexSavedSqlFilesByDatabase, stripDatabaseSavedSqlTreeNodes, supportsDatabaseSavedSqlTree, withDatabaseSavedSqlRoot } from "@/lib/savedSql/savedSqlDatabaseTree";
import { encodeSqlServerLinkedSchema, parseSqlServerLinkedSchema } from "@/lib/database/sqlServerLinkedServers";
import { formatMongoIndexKeyPattern, inferMongoCompletionFields, type MongoCompletionField, type MongoCompletionIndex } from "@/lib/mongo/mongoCompletion";
import type { SoqlCompletionField, SoqlCompletionObject } from "@/lib/soql/soqlCompletion";
import type { SalesforceCurrentUser } from "@/types/salesforce";
import { flattenElasticsearchMappingFields, type ElasticsearchCompletionField } from "@/lib/elasticsearch/elasticsearchCompletion";
import { isMongoLegacyDriverProfile } from "@/lib/mongo/mongoCapabilities";
import { mongoCollectionKindFromNode, toMongoCollectionKind, visibleMongoCollections } from "@/lib/sidebar/mongoCollectionMutation";
import { completionSchemasFromTree, completionTablesFromTree } from "@/lib/metadata/completionTreeIndex";
import { kvRootNodeLabel } from "@/lib/kv/kvRootPresentation";
import { etcdPermissionsAllowKey } from "@/lib/etcd/keyPermissions";
import { REDIS_SCAN_PAGE_SIZE_DEFAULT } from "@/lib/redis/redisKeyPattern";
import { limitRedisDatabaseList, normalizeRedisDatabaseAliases, redisDatabaseAlias, redisDatabaseLabel } from "@/lib/redis/redisDatabaseAlias";
import { normalizeRedisKeyTemplates } from "@/lib/redis/redisKeyTemplates";
import { appendAgentDriverUpdateHint, connectionUsesSsh, hasAgentDriverUpdate, hasInstalledAgentVersion, type AgentDriverInstallState } from "@/lib/connection/agentDriverInstallHint";
import { appendConnectionErrorHints, isMysqlMissingPasswordFailure, isMysqlPasswordExpiredFailure, isSqliteMissingEncryptionPasswordFailure } from "@/lib/connection/connectionErrorHints";
import { connectionNeedsPasswordPrompt, pluginConnectionNeedsPasswordPrompt } from "@/lib/connection/connectionPassword";
import { isSavedCredential } from "@/lib/security/passwordViewer";
import { createFrontendPluginRegistry } from "@/lib/plugins/frontendPlugin";
import { appendVisibleDatabaseSelection } from "@/lib/connection/connectionVisibleDatabases";
import { buildXuguTypeMemberNodes, isXuguTypeMemberContainer } from "@/lib/sidebar/xuguTypeMembers";
import { isXuguPublicSynonymScope, isXuguSchedulerJobScope, isXuguSyntheticScope, sortXuguSchemaInfos, xuguSchemaDisplayName, XUGU_PUBLIC_SYNONYM_SCOPE, XUGU_SCHEDULER_JOB_SCOPE } from "@/lib/sidebar/xuguPublicSynonyms";
import { filterNacosNamespacesForSidebar, normalizeNacosNamespacesForDisplay } from "@/lib/nacos/nacosNamespaceVisibility";
import { buildPackageMemberNodes, markPackageNodesExpandable, packageMemberGroupOwnerId } from "@/lib/sidebar/packageMembers";
import { configuredDatabaseProductName, connectionConfigFingerprint, normalizeDatabaseConnectionInfo } from "@/lib/connection/connectionDatabaseInfo";
import { withoutSshLocalPorts } from "@/lib/connection/sshLocalPort";
import { mysqlDataCharsetChanged, mysqlDataCharsetChangeBlocked } from "@/lib/connection/mysqlDataCharset";
import { driverProfileObjectTreeProfileForConnection } from "@/lib/database/driverProfileExtensions";
import { createMetadataLoadTrace, logMetadataLoadTrace, MetadataLoadCoordinator, type MetadataLoadTraceLogger } from "@/lib/metadata/metadataLoadCoordinator";
import type { MetadataScopeInput } from "@/lib/metadata/metadataLoadScope";
import { MetadataResultCache, type MetadataCacheInvalidation } from "@/lib/metadata/metadataResultCache";
import { getCachedTableColumns, invalidateTableMetadataCache, loadTableColumns, loadTableIndexes } from "@/lib/metadata/tableMetadataCache";
import { buildColumnIndexMap, columnIndexNameKey } from "@/lib/dataGrid/dataGridColumnIndexIcon";
import { cancelObjectDdlLoadsForConnection, cancelObjectDdlLoadsForDatabase, invalidateObjectDdlCache } from "@/lib/metadata/objectDdlCache";
import { cancelObjectMetadataLoadsForConnection, cancelObjectMetadataLoadsForDatabase } from "@/lib/metadata/objectMetadataCache";
import { metadataLoadBudgetMs } from "@/lib/metadata/metadataLoadBudget";
import { clearMetadataRuntimeCacheForConnection, clearMetadataRuntimeCacheForDatabase } from "@/lib/metadata/metadataRuntimeCache";
import { invalidateObjectBrowserRowsCache } from "@/lib/table/objectBrowserRowsCache";
import { MetadataTaskLimiter } from "@/lib/metadata/metadataTaskLimiter";
import { retryCompletionMetadata } from "@/lib/metadata/completionMetadataRetry";
import { buildCustomTypeTreeChildren } from "@/lib/sidebar/customTypeTree";
import { TreeNodeLoadRegistry, type TreeNodeLoadHandle } from "@/lib/metadata/treeNodeLoadHandle";
import { buildXuguTablespaceChildren } from "@/lib/sidebar/xuguTablespaces";
import i18n, { currentLocale } from "@/i18n";
import { useToast } from "@/composables/useToast";
import type { MqAdminConfig } from "@/types/mq";
import type { MqttSavedTopic } from "@/types/mqtt";
import { RABBITMQ_MQ_TENANT, resolveMqSystemKindFromConnection } from "@/lib/mq/mqConsoleDefaults";
import { applySidebarDatabaseStorage, applySidebarTableStorage, sidebarDatabaseNames, supportsSidebarDatabaseStorage, supportsSidebarTableStorage, type SidebarTableStorageScope } from "@/lib/sidebar/sidebarDatabaseStorage";
import { connectionHasConfiguredSidebarVisibleFilter, nacosVisibleNamespaceSummary, sidebarVisibleFilterSummary } from "@/lib/sidebar/sidebarVisibleFilterSummary";
import { connectionCanConfigureSidebarVisibleDatabases } from "@/lib/sidebar/sidebarVisibleFilterMenu";
import { isTdengineStableTableType } from "@/lib/table/tableEditing";

const PINNED_TREE_NODES_STORAGE_KEY = "dbx-pinned-tree-nodes";
const ACTIVE_CONNECTION_STORAGE_KEY = "dbx-active-connection";
const SIDEBAR_TABLE_NAME_FILTERS_STORAGE_KEY = "dbx-sidebar-table-name-filters";
const CONNECTION_HEALTH_CHECK_TTL_MS = 2000;
const CONNECTION_HEALTH_CHECK_TIMEOUT_MS = 5000;
/** How long a successful driver/pool warm-up is trusted before the next tab
 * activation warms the same pool target again. */
const CONNECTION_PREWARM_TTL_MS = 30_000;
const DISCONNECT_REQUEST_TIMEOUT_MS = 5_000;
/**
 * 被动重连退避/熔断（只作用于显式标了 `passive: true` 的后台路径，用户操作永远不拦）。
 * 企业零信任/安全接入客户端会为每一次到受保护数据库的**新建连接**做一次授权检查，
 * 失败时弹一个原生「警告」框——所以一次故障若被面板轮询、自动刷新、页签恢复反复重连，
 * 用户看到的就是满屏弹框。这里把「失败后的被动重连」逐级收敛：第 1 次失败后 15s、
 * 第 2 次 60s、第 3 次 5min 内不再发起 connectDb；第 4 次起**完全停止被动重连**，
 * 直到任意一次成功连接（含用户手动连接）清空退避。
 */
const AUTOMATIC_RECONNECT_BACKOFF_MS = [15_000, 60_000, 300_000] as const;
const METADATA_LIST_PAGE_CACHE_TTL_MS = 30_000;
const METADATA_LIST_PAGE_CACHE_MAX_ENTRIES = 160;
const SIDEBAR_DATABASE_STORAGE_CACHE_TTL_MS = 30_000;
const SIDEBAR_DATABASE_STORAGE_CACHE_MAX_ENTRIES = 32;
const SIDEBAR_TABLE_STORAGE_CACHE_MAX_ENTRIES = 64;
const SIDEBAR_TABLE_SEARCH_INDEX_CACHE_MAX_ENTRIES = 32;
/** Above this many schemas an unattributed index beats hundreds of round trips. */
const SIDEBAR_TABLE_SEARCH_INDEX_MAX_SCHEMA_SCOPES = 200;
export const COMPLETION_METADATA_CONCURRENCY = 2;
export type CompletionRemoteObserver = (request: Promise<unknown>) => void;
type TrackCompletionRequest = <T>(request: Promise<T>) => Promise<T>;
type CompletionRequestOptions = { activateConnection?: boolean; allowConnection?: boolean; requireComplete?: boolean; onRemote?: CompletionRemoteObserver };
type CompletionTableOptions = CompletionRequestOptions & { verifySchemaMetadata?: boolean; oracleScope?: OracleCompletionTableScope };
const MONGO_LEGACY_DRIVER_PROFILE = "mongodb-legacy";
const MONGO_LEGACY_DRIVER_LABEL = "MongoDB (Legacy)";
const XUGU_TABLE_CHILD_METADATA_AGENT_VERSION = "0.1.23";
const SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE = "Connection attempt was superseded by a newer attempt";
const SHARDINGSPHERE_PROXY_VERSION_MARKER = "shardingsphere-proxy";
const MYCAT_VERSION_MARKER = "mycat";

export interface EtcdAccessCapabilities {
  /** May access cluster-wide administration APIs such as status and leases. */
  admin: boolean;
  /** Has at least one etcd role that permits writes to a Key range. */
  writable: boolean;
  /** Null means unrestricted; otherwise writes are limited to these etcd ranges. */
  writePermissions: api.EtcdAuthPermission[] | null;
}

const unrestrictedEtcdAccess: EtcdAccessCapabilities = { admin: true, writable: true, writePermissions: null };
const restrictedEtcdAccess: EtcdAccessCapabilities = { admin: false, writable: false, writePermissions: [] };
const fallbackEtcdV2Access: EtcdAccessCapabilities = { admin: false, writable: true, writePermissions: null };

function usesProxyLogicalTables(databaseInfo: DatabaseConnectionInfo | undefined): boolean {
  const version = databaseInfo?.productVersion?.toLowerCase() ?? "";
  const serverComment = databaseInfo?.serverComment?.toLowerCase() ?? "";
  return version.includes(SHARDINGSPHERE_PROXY_VERSION_MARKER) || version.includes(MYCAT_VERSION_MARKER) || serverComment.includes(MYCAT_VERSION_MARKER);
}

function mysqlTableListSourceChanged(config: ConnectionConfig, databaseInfo: DatabaseConnectionInfo): boolean {
  return config.db_type === "mysql" && usesProxyLogicalTables(config.database_info) !== usesProxyLogicalTables(databaseInfo);
}

// A MySQL server version change means the connection is talking to a different
// server (e.g. the deployment was swapped from 5.7 to 8.0 between disconnect
// and reconnect), so the database list cached from the old server is stale
// even though the table enumeration source did not change.
function mysqlServerVersionChanged(config: ConnectionConfig, databaseInfo: DatabaseConnectionInfo): boolean {
  const previousVersion = config.database_info?.productVersion;
  const nextVersion = databaseInfo.productVersion;
  return config.db_type === "mysql" && !!previousVersion && !!nextVersion && previousVersion !== nextVersion;
}

function normalizeTableNameFilter(filter: Partial<TableNameFilter> | undefined | null): TableNameFilter {
  const normalizePatterns = (patterns: unknown): string[] => (Array.isArray(patterns) ? patterns.map((pattern) => (typeof pattern === "string" ? pattern.trim() : "")).filter(Boolean) : []);
  return {
    includePatterns: normalizePatterns(filter?.includePatterns),
    excludePatterns: normalizePatterns(filter?.excludePatterns),
  };
}

function tableNameFilterIsEmpty(filter: TableNameFilter | undefined | null): boolean {
  return !filter || (filter.includePatterns.length === 0 && filter.excludePatterns.length === 0);
}

function loadSidebarTableNameFilters(): Record<string, TableNameFilter> {
  if (typeof localStorage === "undefined") return {};
  try {
    const parsed = JSON.parse(localStorage.getItem(SIDEBAR_TABLE_NAME_FILTERS_STORAGE_KEY) || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, TableNameFilter> = {};
    for (const [key, value] of Object.entries(parsed)) {
      const filter = normalizeTableNameFilter(value as Partial<TableNameFilter>);
      if (!tableNameFilterIsEmpty(filter)) result[key] = filter;
    }
    return result;
  } catch {
    return {};
  }
}

function saveSidebarTableNameFilters(filters: Record<string, TableNameFilter>) {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(SIDEBAR_TABLE_NAME_FILTERS_STORAGE_KEY, JSON.stringify(filters));
}

function sidebarObjectGroupPageSize(): number {
  const settingsStore = useSettingsStore();
  const size = settingsStore.desktopSettings.sidebar_table_page_size;
  return typeof size === "number" && size > 0 ? size : 500;
}

/**
 * Upper bound for a single remote fuzzy table-search result set.
 *
 * Every fuzzy match travels database → IPC → store → tree rendering, so an
 * unbounded result set (e.g. a single-letter query against a large schema)
 * would push thousands of rows through the whole pipeline. The budget is 4×
 * the default page size (500) and comfortably covers the reported #6190
 * schema (801 fuzzy matches) while keeping a single IPC payload bounded.
 * Queries whose fuzzy match set exceeds the budget are truncated; narrowing
 * the query reaches later tables.
 */
export const SIDEBAR_TABLE_SEARCH_RESULT_BUDGET = 2000;

function isFlatMqConnection(config: ConnectionConfig | undefined): boolean {
  if (!config || config.db_type !== "mq") return false;
  if (config.driver_profile === "kafka" || config.driver_profile === "rocketmq" || config.driver_profile === "rabbitmq") return true;
  const kind = (config.external_config as Partial<MqAdminConfig> | undefined)?.systemKind;
  return kind === "kafka" || kind === "rocketmq" || kind === "rabbitmq";
}

type ImportSource = "dbx" | "navicat" | "dbeaver" | "datagrip" | "sqlark" | "rdm" | "another-redis";

interface LocateTableTarget {
  catalog?: string;
  connectionId: string;
  database: string;
  schema?: string;
  tableName: string;
}

function nodeIdPart(value: string): string {
  return encodeURIComponent(value);
}

function sqlServerLinkedRootId(connectionId: string): string {
  return `${connectionId}:__linked_servers`;
}

function sqlServerLinkedServerId(connectionId: string, server: string): string {
  return `${sqlServerLinkedRootId(connectionId)}:${nodeIdPart(server)}`;
}

function sqlServerLinkedCatalogId(connectionId: string, server: string, catalog: string): string {
  return `${sqlServerLinkedServerId(connectionId, server)}:${nodeIdPart(catalog)}`;
}

function dorisCatalogId(connectionId: string, catalog: string): string {
  return `${connectionId}:doris-catalog:${nodeIdPart(catalog)}`;
}

function dorisCatalogDatabaseId(connectionId: string, catalog: string, database: string): string {
  return `${dorisCatalogId(connectionId, catalog)}:${nodeIdPart(database)}`;
}

function sqlServerLinkedRuntimeDatabase(config?: ConnectionConfig): string {
  return config?.database?.trim() || "master";
}

function sqlServerLinkedRootNode(connectionId: string, database: string): TreeNode {
  return {
    id: sqlServerLinkedRootId(connectionId),
    label: "tree.linkedServers",
    type: "linked-server-root",
    connectionId,
    database,
    isExpanded: false,
    children: [],
  };
}

function ensureSqlServerLinkedRootNode(connectionId: string, children: TreeNode[], config?: ConnectionConfig): TreeNode[] {
  if (config?.db_type !== "sqlserver") return children;
  if (children.some((child) => child.type === "linked-server-root" || child.id === sqlServerLinkedRootId(connectionId))) {
    return children;
  }
  return [...children, sqlServerLinkedRootNode(connectionId, sqlServerLinkedRuntimeDatabase(config))];
}

// Temporary storage for DataGrip import payload (used to read Keychain passwords after import)
let pendingDataGripPayload: { format: "datagrip-import"; dataSources: string; dataSourcesLocal?: string; dbForestConfig?: string } | null = null;

interface TreeClipboardTableEntry {
  connectionId: string;
  database: string;
  schema?: string;
  tableName: string;
  tableComment?: string | null;
}

interface TreeClipboardConnectionEntry {
  config: ConnectionConfig;
  sourceGroupId: string | null;
}

export type TreeClipboard =
  | {
      kind: "table-copy";
      tables: TreeClipboardTableEntry[];
    }
  | {
      kind: "view-copy";
      connectionId: string;
      database: string;
      schema?: string;
      viewName: string;
    }
  | {
      kind: "connection-copy";
      connections: TreeClipboardConnectionEntry[];
    }
  | {
      kind: "saved-sql-copy";
      fileIds: string[];
    };

interface LoadTreeOptions {
  background?: boolean;
  isCurrent?: () => boolean;
  force?: boolean;
  connectedOnly?: boolean;
  expectedSidebarSearchQuery?: string;
  searchFilter?: string;
  // Set by the sidebar search walker: the load runs in the background, so a connection that
  // cannot be reached must not leave the raw driver error on the node (see
  // withSidebarSearchLoad).
  sidebarSearch?: boolean;
  visibilityOnly?: boolean;
  // Explicit actions can load the unfiltered backing group while the global search
  // continues to control presentation; normal watcher refreshes still reject mismatches.
  allowGlobalSearchMismatch?: boolean;
  onChildrenApplied?: (node: TreeNode) => void;
  sidebarTableSearchParentId?: string;
  expectedSidebarTableSearchQuery?: string;
  tableNameFilterScopeKey?: string;
  expectedTableNameFilterRevision?: number;
  preserveCollapsedChildren?: boolean;
}

interface PersistedTreeChildrenLoadResult {
  hit: boolean;
  isStale: boolean;
}

type MetadataListPageResult = TableInfo[] | ObjectInfo[] | SchemaInfo[];

type BeforeConnectHandler = (config: ConnectionConfig) => Promise<void>;

export const CONNECTION_ATTEMPT_CANCELLED_MESSAGE = "Connection attempt was cancelled";
/** Thrown when a no-save-password connection is connected without a typed password. */
export const CONNECTION_PASSWORD_REQUIRED_MESSAGE = "Password is required for this connection";
/**
 * Thrown by passive wake-ups (callers passing `skipIfClosedByUser`) when the user
 * explicitly closed the connection in this session and nothing reconnected it since.
 * Such callers should stay in a "closed" state and let the user reconnect on purpose.
 */
export const CONNECTION_CLOSED_BY_USER_MESSAGE = "Connection was closed by the user";
const PLUGIN_CONFIG_RECONNECT_PASSWORD_MESSAGE = "Plugin settings were saved, but the connection was disconnected because its password is not available. Reconnect manually to apply the new settings.";

function metadataDriverProfile(config?: ConnectionConfig): string | undefined {
  return config?.driver_profile || config?.db_type;
}

export const useConnectionStore = defineStore("connection", () => {
  const settingsStore = useSettingsStore();
  const tunnelProfileStore = useTunnelProfileStore();
  const connections = ref<ConnectionConfig[]>([]);
  const ephemeralConnectionIds = new Set<string>();
  const isDesktop = isTauriRuntime();
  // Prefer a safe read so Node/vitest (missing or partial storage mocks) do not
  // throw when query tabs resolve connection db_type defaults via this store.
  const activeConnectionId = ref<string | null>(
    (() => {
      try {
        const storage = globalThis.localStorage;
        if (!storage || typeof storage.getItem !== "function") return null;
        return storage.getItem(ACTIVE_CONNECTION_STORAGE_KEY);
      } catch {
        return null;
      }
    })(),
  );
  const selectedTreeNodeId = ref<string | null>(null);
  const selectedTreeNodeIds = ref<string[]>([]);
  // O(1) membership set — rebuilds only when selectedTreeNodeIds changes.
  // Avoids O(N) Array.includes() in every visible TreeItem's isMultiSelected
  // computed during scrolling and selection changes.
  const selectedTreeNodeIdsSet = computed(() => new Set(selectedTreeNodeIds.value));
  const treeSelectionAnchorId = ref<string | null>(null);
  // Legacy name: this flag now covers homogeneous checkbox selections for both
  // connections and connection groups. Connection-only toolbars still filter
  // selected ids against the saved connection list.
  const connectionMultiSelectActive = ref(false);
  const treeClipboard = ref<TreeClipboard | null>(null);

  watch(activeConnectionId, (id) => {
    try {
      const storage = globalThis.localStorage;
      if (!storage || typeof storage.setItem !== "function" || typeof storage.removeItem !== "function") return;
      if (id) storage.setItem(ACTIVE_CONNECTION_STORAGE_KEY, id);
      else storage.removeItem(ACTIVE_CONNECTION_STORAGE_KEY);
    } catch {
      // Ignore storage failures in non-browser / partial mock environments.
    }
  });
  const treeNodes = ref<TreeNode[]>([]);
  const relationalNavigationSelections = ref<Record<string, RelationalNavigationSelection>>(
    (() => {
      try {
        return parseRelationalNavigationSelections(globalThis.localStorage?.getItem("dbx-relational-navigation-scopes") ?? null);
      } catch {
        return {};
      }
    })(),
  );
  function relationalNavigationSelection(container: RelationalNavigationContainer, availableNames: readonly string[], discoveryComplete: boolean, defaultName?: string): RelationalNavigationSelection {
    return resolveRelationalNavigationSelection({ saved: relationalNavigationSelections.value[relationalNavigationContainerKey(container)], defaultName, availableNames, discoveryComplete });
  }
  function setRelationalNavigationSelection(container: RelationalNavigationContainer, selection: RelationalNavigationSelection) {
    relationalNavigationSelections.value = { ...relationalNavigationSelections.value, [relationalNavigationContainerKey(container)]: selection };
    try {
      globalThis.localStorage?.setItem("dbx-relational-navigation-scopes", JSON.stringify(relationalNavigationSelections.value));
    } catch {}
  }
  const relationalNavigationExpandedIds = reactive(new Set<string>());
  const relationalNavigationQueue = createRelationalNavigationQueue();
  function relationalNavigationSelectionSnapshot(connectionId: string): string {
    const prefix = `[${JSON.stringify(connectionId)},`;
    return JSON.stringify([Object.entries(relationalNavigationSelections.value).filter(([key]) => key.startsWith(prefix)), [...relationalNavigationDefaults].filter(([key]) => key.startsWith(prefix))]);
  }
  const relationalNavigationDiscovery = reactive(new Map<string, string>());
  const relationalNavigationDefaults = reactive(new Map<string, { token: string; name?: string }>());
  const relationalNavigationDefaultReads = new Map<string, { token: string; promise: Promise<void> }>();
  function relationalNavigationDefaultName(container: RelationalNavigationContainer): string | undefined {
    const config = getConfig(container.connectionId);
    if (container.kind === "database") return config?.database;
    if (container.linkedServer) return undefined;
    if (config?.default_schema !== undefined) return config.default_schema;
    const current = relationalNavigationDefaults.get(relationalNavigationContainerKey(container));
    return current?.token === relationalNavigationDefaultToken(container) ? current.name : undefined;
  }
  function relationalNavigationDefaultToken(container: RelationalNavigationContainer): string {
    return JSON.stringify([connectionStateRevision(container.connectionId), metadataGenerationFor(container.connectionId)]);
  }
  async function readRelationalNavigationDefault(container: RelationalNavigationContainer) {
    const config = getConfig(container.connectionId);
    if (container.kind !== "schema" || config?.default_schema !== undefined || container.linkedServer || !connectedIds.value.has(container.connectionId) || isConnectionClosedByUser(container.connectionId)) return;
    const key = relationalNavigationContainerKey(container);
    const token = relationalNavigationDefaultToken(container);
    if (relationalNavigationDefaults.get(key)?.token === token) return;
    const existing = relationalNavigationDefaultReads.get(key);
    if (existing?.token === token) return existing.promise;
    const databaseType = effectiveDatabaseTypeForConnection(config);
    const sql =
      databaseType === "oracle" || databaseType === "oceanbase-oracle"
        ? "SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL"
        : databaseType === "postgres"
          ? "SELECT current_schema()"
          : databaseType === "sqlserver"
            ? "SELECT SCHEMA_NAME()"
            : databaseType === "saphana"
              ? "SELECT CURRENT_SCHEMA FROM DUMMY"
              : undefined;
    if (!sql) return;
    const read = { token, promise: Promise.resolve() };
    read.promise = (async () => {
      try {
        const result = await withMetadataLoadTimeout(container.connectionId, api.executeQuery(container.connectionId, container.database ?? config?.database ?? "", sql, undefined, undefined, { maxRows: 1, catalog: container.catalog }), "schemas");
        if (!connectedIds.value.has(container.connectionId) || isConnectionClosedByUser(container.connectionId) || token !== relationalNavigationDefaultToken(container)) return;
        const value = result.rows[0]?.[0];
        relationalNavigationDefaults.set(key, { token, name: typeof value === "string" ? value : undefined });
      } catch {
        // An unresolved default leaves the browser on the explicitly saved scope or all.
      } finally {
        if (relationalNavigationDefaultReads.get(key) === read) relationalNavigationDefaultReads.delete(key);
      }
    })();
    relationalNavigationDefaultReads.set(key, read);
    return read.promise;
  }
  function relationalNavigationDiscoveryToken(node: TreeNode): string {
    const config = node.connectionId ? getConfig(node.connectionId) : undefined;
    return JSON.stringify([
      node.connectionId ? connectionStateRevision(node.connectionId) : null,
      node.connectionId ? metadataGenerationFor(node.connectionId, node.type === "connection" ? undefined : node.database) : null,
      config?.visible_databases,
      config?.visible_schemas,
      config?.schema_visibility,
      config?.visible_database_patterns,
      config?.show_system_schemas,
    ]);
  }
  async function markRelationalNavigationDiscovered(node: TreeNode) {
    const discoveryToken = relationalNavigationDiscoveryToken(node);
    if (!node.connectionId) return;
    const config = getConfig(node.connectionId);
    const schemas = (node.children ?? []).filter((child) => child.type === "schema" || child.type === "linked-server-schema");
    const kind = schemas.length || connectionUsesVisibleSchemaFilter(config) || ((node.type === "database" || node.type === "linked-server-catalog") && isSchemaAware(effectiveDatabaseTypeForConnection(config))) ? "schema" : "database";
    const ranges = schemas.length ? schemas : (node.children ?? []).filter((child) => child.type === "database");
    const container: RelationalNavigationContainer = { connectionId: node.connectionId, kind, database: node.database, catalog: node.catalog, linkedServer: node.linkedServer, linkedCatalog: node.linkedCatalog, linkedSchema: node.linkedSchema };
    await readRelationalNavigationDefault(container);
    if (discoveryToken !== relationalNavigationDiscoveryToken(node) || !connectedIds.value.has(node.connectionId)) return;
    relationalNavigationDiscovery.set(node.id, discoveryToken);
    const saved = relationalNavigationSelections.value[relationalNavigationContainerKey(container)];
    if (!saved || saved.kind === "all") return;
    const resolved = resolveRelationalNavigationSelection({ saved, availableNames: ranges.map((range) => (kind === "schema" ? (range.linkedSchema ?? range.schema ?? range.label) : (range.database ?? range.label))), discoveryComplete: true, defaultName: relationalNavigationDefaultName(container) });
    if (JSON.stringify(resolved) !== JSON.stringify(saved)) setRelationalNavigationSelection(container, resolved);
  }
  function relationalNavigationGroups(container: RelationalNavigationContainer, sources: readonly RelationalNavigationSource[], discoveryComplete: boolean, selection: RelationalNavigationSelection): TreeNode[] {
    return projectRelationalNavigationGroups({ container, selection, sources, discoveryComplete, isLoaded: (node) => isTreeNodeChildrenLoaded(node.id), expandedIds: relationalNavigationExpandedIds });
  }
  function projectRelationalNavigationTree(nodes: readonly TreeNode[], sourceTree = false, includeObjects = true): TreeNode[] {
    const selectorsOnly = !sourceTree && !includeObjects;
    return (selectorsOnly ? nodes.filter((node) => !isTreeGroupNodeType(node.type)) : nodes).map((node) => {
      const config = node.connectionId ? getConfig(node.connectionId) : undefined;
      const children = node.children;
      if (!children?.length) return node;
      const databaseType = effectiveDatabaseTypeForConnection(config);
      const eligible = config && !databaseManifestEntry(databaseType)?.specializedSurface;
      const schemas = eligible ? children.filter((child) => child.type === "schema" || child.type === "linked-server-schema") : [];
      const databases = eligible && (node.type === "connection" || node.type === "doris-catalog") && !isSchemaAware(databaseType) ? children.filter((child) => child.type === "database") : [];
      const ranges = schemas.length ? schemas : databases;
      if (!node.connectionId || !ranges.length) return { ...node, children: projectRelationalNavigationTree(children, sourceTree, includeObjects) };
      const container: RelationalNavigationContainer = { connectionId: node.connectionId, kind: schemas.length ? "schema" : "database", database: node.database, catalog: node.catalog, linkedServer: node.linkedServer, linkedCatalog: node.linkedCatalog, linkedSchema: node.linkedSchema };
      const names = ranges.map((range) => (container.kind === "schema" ? (range.linkedSchema ?? range.schema ?? range.label) : (range.database ?? range.label)));
      const defaultName = relationalNavigationDefaultName(container);
      const discoveryComplete = relationalNavigationDiscovery.get(node.id) === relationalNavigationDiscoveryToken(node);
      const selection = relationalNavigationSelection(container, names, discoveryComplete, defaultName);
      if (sourceTree)
        return {
          ...node,
          children: projectRelationalNavigationTree(
            children.filter((child) => !ranges.includes(child) || selection.kind === "all" || names[ranges.indexOf(child)] === selection.name),
            true,
          ),
        };
      const selector: TreeNode = {
        id: `__relational_scope:${relationalNavigationContainerKey(container)}`,
        type: "relational-scope",
        label: container.kind,
        connectionId: node.connectionId,
        relationalNavigationContainer: container,
        relationalNavigationOptions: names,
        relationalNavigationSelection: selection,
      };
      const flatChildren = ranges.flatMap((range, index) => {
        if (selection.kind === "named" && names[index] !== selection.name) return [];
        return (range.children ?? []).filter((child) => !isTreeGroupNodeType(child.type)).map((child) => (!selectorsOnly && selection.kind === "all" && child.type !== "load-more" ? { ...child, relationalNavigationOwner: names[index] } : child));
      });
      const utilities = children.filter((child) => !ranges.includes(child));
      if (selectorsOnly) return { ...node, children: [selector, ...projectRelationalNavigationTree(flatChildren, false, false), ...projectRelationalNavigationTree(utilities, false, false)] };
      const sources: RelationalNavigationSource[] = ranges.flatMap((range, index) => (range.children ?? []).filter((child) => isTreeGroupNodeType(child.type)).map((group) => ({ node: group, name: names[index] })));
      const sourcesDiscovered = discoveryComplete && ranges.every((range, index) => (selection.kind === "named" && names[index] !== selection.name) || isTreeNodeChildrenLoaded(range.id));
      const groups = relationalNavigationGroups(container, sources, sourcesDiscovered, selection);
      const simple = sidebarNavigationSettings(useSettingsStore().editorSettings, node.connectionId).sidebarObjectDisplay === "simple";
      const ordinary = (group: TreeNode) => !!objectTypesForGroupNode(group.type, databaseType);
      return { ...node, children: [selector, ...groups.filter((group) => !simple || !ordinary(group)), ...(simple ? groups.filter(ordinary).flatMap((group) => group.children ?? []) : []), ...flatChildren, ...projectRelationalNavigationTree(utilities)] };
    });
  }
  function relationalNavigationAllowsScope(scope: { connectionId: string; database: string; schema?: string; catalog?: string }): boolean {
    if (databaseManifestEntry(effectiveDatabaseTypeForConnection(getConfig(scope.connectionId)))?.specializedSurface) return true;
    const visit = (nodes: readonly TreeNode[]): boolean =>
      nodes.some((node) => (node.connectionId === scope.connectionId && node.database === scope.database && node.catalog === scope.catalog && (scope.schema === undefined || node.schema === scope.schema)) || (!isTreeGroupNodeType(node.type) && visit(node.children ?? [])));
    return visit(projectRelationalNavigationTree(treeNodes.value, true));
  }
  function relationalNavigationSearchChildren(node: TreeNode): TreeNode[] {
    const path = findNodePathByIdentity(treeNodes.value, node.id, { connectionId: node.connectionId ?? "", database: node.database ?? "", schema: node.schema, catalog: node.catalog, nodeType: node.type });
    const current = path?.[path.length - 1] ?? node;
    return projectRelationalNavigationTree([current], true)[0].children ?? [];
  }
  function revealRelationalNavigationPath(path: readonly TreeNode[]) {
    for (let index = 0; index < path.length - 1; index++) {
      const parent = path[index];
      const child = path[index + 1];
      const selector = projectRelationalNavigationTree([parent])[0].children?.find((node) => node.type === "relational-scope");
      if (!selector?.relationalNavigationContainer || selector.relationalNavigationSelection?.kind === "all") continue;
      const name = selector.relationalNavigationContainer.kind === "schema" ? (child.linkedSchema ?? child.schema) : child.database;
      if (name === undefined || !selector.relationalNavigationOptions?.includes(name)) continue;
      setRelationalNavigationSelection(selector.relationalNavigationContainer, { kind: "named", name });
    }
    const target = path[path.length - 1];
    if (!target) return;
    const expand = (nodes: readonly TreeNode[]): boolean =>
      nodes.some((node) => {
        if (node.id === target.id || expand(node.children ?? [])) {
          if (node.relationalNavigationSources) relationalNavigationExpandedIds.add(node.id);
          return true;
        }
        return false;
      });
    expand(projectRelationalNavigationTree(treeNodes.value));
  }
  async function changeRelationalNavigationSelection(container: RelationalNavigationContainer, selection: RelationalNavigationSelection, persist = true) {
    if (persist) setRelationalNavigationSelection(container, selection);
    else await readRelationalNavigationDefault(container);
    const connection = findConnectionNode(container.connectionId);
    if (!connection || !connectedIds.value.has(container.connectionId)) return;
    const visit = (nodes: readonly TreeNode[]): TreeNode[] => nodes.flatMap((node) => [node, ...visit(node.children ?? [])]);
    const parent = visit([connection]).find(
      (node) =>
        node.catalog === container.catalog &&
        node.database === container.database &&
        node.linkedServer === container.linkedServer &&
        node.linkedCatalog === container.linkedCatalog &&
        node.linkedSchema === container.linkedSchema &&
        (container.kind === "database" ? node.type === "connection" || node.type === "doris-catalog" : node.type === "connection" || node.type === "database" || node.type === "linked-server-catalog"),
    );
    const candidates = (parent?.children ?? []).filter((node) => (container.kind === "database" ? node.type === "database" : node.type === "schema" || node.type === "linked-server-schema"));
    if (!persist)
      selection = relationalNavigationSelection(
        container,
        candidates.map((range) => (container.kind === "schema" ? (range.linkedSchema ?? range.schema ?? range.label) : (range.database ?? range.label))),
        false,
        relationalNavigationDefaultName(container),
      );
    for (const range of candidates) {
      const name = container.kind === "schema" ? (range.linkedSchema ?? range.schema ?? range.label) : (range.database ?? range.label);
      if (selection.kind === "named" && name !== selection.name) continue;
      if (!connectedIds.value.has(container.connectionId)) return;
      if (!isTreeNodeChildrenLoaded(range.id)) {
        if (range.catalog && connectionIsDorisFamilyCatalogCapable(getConfig(container.connectionId))) await loadDorisCatalogTables(range, { connectedOnly: true, background: true });
        else await loadTables(container.connectionId, range.database ?? "", range.schema, { connectedOnly: true, background: true });
      }
    }
    preloadRelationalNavigation(container.connectionId);
  }
  type RelationalDirectoryScope = { source: TreeNode; types: readonly string[]; filter: string | undefined };
  type RelationalDirectoryPage = {
    key: string;
    read: () => Promise<void>;
    isCurrent: (id: string) => boolean;
    progress?: RelationalDirectoryScope & { request?: Promise<unknown>; observers: Set<CompletionRemoteObserver> };
  };
  const relationalDirectoryPages = new Map<string, RelationalDirectoryPage>();
  const completeRelationalDirectories = new Map<string, RelationalDirectoryScope & { current: () => boolean; objects: ObjectInfo[] }>();
  function completeRelationalDirectoryObjects(node: TreeNode, types: readonly string[]): ObjectInfo[] | undefined {
    if (!node.connectionId || node.linkedServer || node.linkedCatalog || node.linkedSchema) return undefined;
    const filter = JSON.stringify(effectiveTableNameFilterForNode(node, activeTableNameFilterForScope({ connectionId: node.connectionId, database: node.database ?? "", schema: node.schema, nodeKind: node.type, catalog: node.catalog })));
    const sources: TreeNode[] = [];
    const visit = (nodes: readonly TreeNode[]) => {
      for (const source of nodes) {
        if (source.connectionId === node.connectionId && source.database === node.database && source.schema === node.schema && source.catalog === node.catalog && !source.linkedServer) sources.push(source);
        if (source.children && !isTreeGroupNodeType(source.type)) visit(source.children);
      }
    };
    visit(treeNodes.value);
    const covered = new Set<string>();
    const objects: ObjectInfo[] = [];
    for (const source of sources) {
      const directory = completeRelationalDirectories.get(source.id);
      if (!directory) continue;
      if (!directory.current()) {
        completeRelationalDirectories.delete(source.id);
        continue;
      }
      if (directory.filter !== filter) continue;
      for (const type of directory.types) if (types.includes(type)) covered.add(type);
      for (const object of directory.objects) {
        if (types.includes(object.object_type)) objects.push(object);
      }
    }
    return types.every((type) => covered.has(type)) ? objects : undefined;
  }
  let nextRelationalDirectoryBatch = 0;
  function preloadRelationalDirectory(sources: TreeNode[], tables: boolean, valid: () => boolean, force = false) {
    const first = sources[0];
    if (!first?.connectionId || first.database === undefined) return;
    const connectionId = first.connectionId;
    const generation = metadataGenerationFor(connectionId, first.database);
    const config = getConfig(connectionId);
    const configFingerprint = config ? connectionConfigFingerprint(config) : undefined;
    const dbType = effectiveDatabaseTypeForConnection(config);
    const objectTypes = [...new Set(sources.flatMap((source) => objectTypesForGroupNode(source.type, dbType) ?? []))];
    const targets = sources.map((source) => {
      const parent = findNode(treeNodes.value, objectGroupRefreshParentId(source) ?? "");
      return { source, epoch: treeNodeLoads.observe(source.id), parent, parentEpoch: parent ? treeNodeLoads.observe(parent.id) : undefined };
    });
    const batchId = ++nextRelationalDirectoryBatch;
    const current = (target: (typeof targets)[number]) => {
      if (!valid() || !target.epoch.isCurrent()) return false;
      let source = treeNodeInSidebarTree(target.source);
      if (!source && target.parent && target.parentEpoch?.isCurrent()) {
        const parent = treeNodeInSidebarTree(target.parent);
        if (parent && parent !== target.parent && !parent.children?.length && ["connectionId", "database", "schema", "catalog", "linkedServer", "linkedCatalog", "linkedSchema"].every((key) => parent[key as keyof TreeNode] === target.parent![key as keyof TreeNode])) {
          setChildren(parent, target.parent.children ?? []);
          source = treeNodeInSidebarTree(target.source);
        }
      }
      if (!source) return false;
      target.source = source;
      return true;
    };
    const querySchema = connectionObjectTreeQuerySchema(config, first.database, first.schema);
    const effectiveSchema = connectionObjectTreeNodeSchema(config, first.database, first.schema);
    const tableNameFilter = effectiveTableNameFilterForNode(first, activeTableNameFilterForScope({ connectionId, database: first.database, schema: first.schema, nodeKind: first.type, catalog: first.catalog }));
    const sourceRevision = tableListSourceRevision(connectionId);
    const objects: ObjectInfo[] = [];
    const nextPage = (offset: number) => {
      if (!targets.some(current)) return;
      const pageSize = 1000;
      const key = JSON.stringify([connectionId, metadataGenerationFor(connectionId), "directory", first.database, first.schema, first.catalog, first.linkedServer, first.linkedCatalog, first.linkedSchema, objectTypes, tableNameFilter, offset, batchId]);
      const progress: NonNullable<RelationalDirectoryPage["progress"]> = { source: first, types: objectTypes, filter: JSON.stringify(tableNameFilter), observers: new Set() };
      function trackPage<T>(request: Promise<T>): Promise<T> {
        progress.request = request;
        for (const observer of progress.observers) observer(request);
        return request.finally(() => {
          progress.request = undefined;
        });
      }
      const page: RelationalDirectoryPage = {
        key,
        progress,
        isCurrent: (id: string) => targets.some((target) => target.source.id === id && current(target)),
        read: async () => {
          if (!targets.some(current)) return;
          const rows = await loadCachedMetadataListPage<ObjectInfo[]>(
            metadataListCacheScope({
              kind: "relational-directory-page",
              connectionId,
              database: first.database,
              schema: querySchema,
              objectTypes,
              limit: pageSize,
              offset,
              extra: { catalog: first.catalog, linkedServer: first.linkedServer, linkedCatalog: first.linkedCatalog, linkedSchema: first.linkedSchema, ...tableNameFilterMetadataExtra(tableNameFilter, sourceRevision), tables },
            }),
            async () => {
              if (tables) {
                const result = await trackPage(listTablesWithOptionalTableNameFilter(connectionId, first.database!, querySchema, undefined, pageSize, offset, objectTypes, first.catalog, tableNameFilter, false));
                if (valid() && sourceRevision === tableListSourceRevision(connectionId)) indexCompletionTables(connectionId, first.database!, effectiveSchema, tableInfosToCompletionTables(result, effectiveSchema, first.catalog));
                return mergeTableInfosIntoObjects([], result, effectiveSchema);
              }
              return trackPage(api.listObjects(connectionId, first.database!, querySchema, objectTypes, undefined, pageSize, offset, first.catalog, tableNameFilter, undefined, { directoryPage: true }));
            },
            { force, isCurrent: () => targets.some(current) },
          );
          if (!targets.some(current)) return;
          if (!tables && sourceRevision === tableListSourceRevision(connectionId)) {
            const tableRows = rows.filter((object) => object.object_type === "TABLE" || object.object_type === "VIEW" || object.object_type === "MATERIALIZED_VIEW");
            if (tableRows.length)
              indexCompletionTables(
                connectionId,
                first.database!,
                effectiveSchema,
                tableInfosToCompletionTables(
                  tableRows.map((object) => ({ name: object.name, table_type: object.object_type, comment: object.comment })),
                  effectiveSchema,
                  first.catalog,
                ),
              );
          }
          if (!tables)
            indexCompletionObjects(
              connectionId,
              first.database!,
              effectiveSchema,
              rows.map(toSqlCompletionObject).filter((object): object is SqlCompletionObject => object !== null),
            );
          for (const row of rows) objects.push(row);
          const complete = rows.length < pageSize;
          for (const target of targets) {
            if (!current(target)) continue;
            const source = target.source;
            const children = objectGroupChildrenFromObjects({ node: source, parentNodeId: objectGroupRefreshParentId(source) ?? source.id, effectiveSchema, objectTypes: objectTypesForGroupNode(source.type, dbType) ?? [], objects });
            setChildren(source, pageTreeChildren(source, children, offset > 0), { reprojectingPagedList: offset > 0 });
            source.objectCount = complete ? children.length : undefined;
            source.oracleNavigationStatus = complete ? undefined : { kind: "unknown", reason: "" };
            if (complete) {
              if (!tableNameFilter) pruneTableVGroupStaleMembers(source, children, tableVGroupKindOfContainerNode(source) !== null);
              const types = objectTypesForGroupNode(source.type, dbType) ?? [];
              const firstPage = source.children;
              const backingList = pagedTreeLists.get(source.id)?.nodes;
              completeRelationalDirectories.set(source.id, {
                source,
                current: () => {
                  const currentConfig = getConfig(connectionId);
                  return (
                    !!currentConfig &&
                    configFingerprint === connectionConfigFingerprint(currentConfig) &&
                    connectedIds.value.has(connectionId) &&
                    !isConnectionClosedByUser(connectionId) &&
                    generation === metadataGenerationFor(connectionId, first.database) &&
                    treeNodeInSidebarTree(source) === source &&
                    isTreeNodeChildrenLoaded(source.id) &&
                    (backingList ? pagedTreeLists.get(source.id)?.nodes === backingList : source.children === firstPage) &&
                    !source.isLoading &&
                    !source.oracleNavigationStatus &&
                    source.objectCount !== undefined
                  );
                },
                types,
                filter: JSON.stringify(tableNameFilter),
                objects: objects.filter((object) => types.includes(object.object_type as DatabaseObjectTreeKind)),
              });
            }
          }
          if (!complete) nextPage(offset + rows.length);
        },
      };
      for (const target of targets) if (current(target)) relationalDirectoryPages.set(target.source.id, page);
      return relationalNavigationQueue
        .enqueue(key, page.read)
        .catch((error) => {
          for (const target of targets) {
            if (!current(target)) continue;
            target.source.oracleNavigationStatus = directoryNavigationError(error);
            target.source.objectCount = undefined;
          }
        })
        .finally(() => {
          for (const target of targets) if (relationalDirectoryPages.get(target.source.id) === page) relationalDirectoryPages.delete(target.source.id);
        });
    };
    return nextPage(0);
  }
  function usesNativeRelationalDirectory(config: ConnectionConfig | undefined): boolean {
    const dbType = effectiveDatabaseTypeForConnection(config);
    return !!config && config.db_type === dbType && (!config.driver_profile || config.driver_profile === dbType) && !config.plugin_id && !config.connection_string?.startsWith("jdbc:") && ["oracle", "oceanbase-oracle", "postgres", "mysql", "sqlserver"].includes(dbType ?? "");
  }
  function preloadRelationalNavigation(connectionId: string, onlySources?: ReadonlySet<string>, force = false) {
    if (!connectedIds.value.has(connectionId) || isConnectionClosedByUser(connectionId)) return;
    const root = findConnectionNode(connectionId);
    if (!root) return;
    const generation = metadataGenerationFor(connectionId);
    const selection = relationalNavigationSelectionSnapshot(connectionId);
    const connected = () => connectedIds.value.has(connectionId) && !isConnectionClosedByUser(connectionId) && generation === metadataGenerationFor(connectionId);
    const valid = () => connected() && selection === relationalNavigationSelectionSnapshot(connectionId);
    const config = getConfig(connectionId);
    const dbType = effectiveDatabaseTypeForConnection(config);
    const nativeBatch = usesNativeRelationalDirectory(config);
    const batches = new Map<string, { sources: TreeNode[]; tables: boolean }>();
    const firstPages: Promise<void>[] = [];
    const enqueuePage = (source: TreeNode, offset = 0, epoch = treeNodeLoads.observe(source.id), batchId = ++nextRelationalDirectoryBatch) => {
      if (!valid()) return;
      const directory = !!objectTypesForGroupNode(source.type, dbType);
      const key = JSON.stringify([connectionId, generation, source.id, source.catalog, source.linkedServer, source.linkedCatalog, source.linkedSchema, offset, "", ...(directory ? [batchId] : [])]);
      const current = () => valid() && epoch.isCurrent() && !!treeNodeInSidebarTree(source);
      const queuedPage = {
        key,
        isCurrent: (id: string) => source.id === id && current(),
        read: async () => {
          if (!current()) return;
          if (!directory && !force && isTreeNodeChildrenLoaded(source.id) && source.objectCount !== undefined && !source.isLoading && !source.oracleNavigationStatus && ![...(source.children ?? []), ...(source.hiddenChildren ?? [])].some((child) => child.type === "load-more")) return;
          const pageSize = nativeBatch ? 1000 : sidebarObjectGroupPageSize();
          const config = getConfig(connectionId);
          if (source.type === "group-extensions" || source.type === "group-event-triggers") {
            const options = { background: true, connectedOnly: true, isCurrent: connected };
            if (source.type === "group-extensions") await loadExtensions(connectionId, source.database ?? "", options);
            else await loadEventTriggers(connectionId, source.database ?? "", options);
            return;
          }
          const objectTypes = objectTypesForGroupNode(source.type, effectiveDatabaseTypeForConnection(config));
          if (!objectTypes || source.database === undefined) return;
          if (offset === 0 && isTreeNodeChildrenLoaded(source.id) && source.objectCount !== undefined) return;
          const options = {
            node: source,
            parentNodeId: objectGroupRefreshParentId(source) ?? source.id,
            querySchema: connectionObjectTreeQuerySchema(config, source.database, source.schema),
            effectiveSchema: connectionObjectTreeNodeSchema(config, source.database, source.schema),
            objectTypes,
            offset,
            pageSize,
            searchFilter: "",
            force,
          };
          const page = source.type === "group-tables" ? await loadPagedTableGroupChildren(options) : await loadPagedObjectGroupChildren(options);
          if (!current()) return;
          const previous = offset ? (source.children ?? []).filter((child) => child.type !== "load-more") : [];
          const merged = [...new Map([...previous, ...page.children].map((child) => [child.id, child])).values()];
          source.objectCount = page.hasMore ? undefined : merged.length;
          source.oracleNavigationStatus = page.hasMore ? { kind: "unknown", reason: "" } : undefined;
          setChildren(source, page.hasMore ? [...merged, buildLoadMoreNode(source, page.nextOffset, pageSize, page.nextAnchor)] : merged);
        },
      };
      if (directory) relationalDirectoryPages.set(source.id, queuedPage);
      const pending = relationalNavigationQueue
        .enqueue(key, queuedPage.read)
        .then(() => {
          if (!current()) return;
          const more = source.children?.find((child) => child.type === "load-more");
          if (more?.loadMore && more.loadMore.offset > offset) enqueuePage(source, more.loadMore.offset, epoch, batchId);
        })
        .catch((error) => {
          if (current()) {
            source.oracleNavigationStatus = directoryNavigationError(error);
            source.objectCount = undefined;
          }
        })
        .finally(() => {
          if (relationalDirectoryPages.get(source.id) === queuedPage) relationalDirectoryPages.delete(source.id);
        });
      if (offset === 0) firstPages.push(pending);
    };
    const visit = (nodes: readonly TreeNode[]) => {
      for (const node of nodes) {
        if (node.type === "group-extensions" || node.type === "group-event-triggers" || objectTypesForGroupNode(node.type, effectiveDatabaseTypeForConnection(getConfig(connectionId)))) {
          const path = findNodePathByIdentity(treeNodes.value, node.id, { connectionId, database: node.database ?? "", schema: node.schema, catalog: node.catalog, nodeType: node.type });
          const source = path?.[path.length - 1];
          if (source && (!onlySources || onlySources.has(source.id))) {
            if (relationalDirectoryPages.get(source.id)?.isCurrent(source.id)) continue;
            const types = objectTypesForGroupNode(source.type, dbType);
            const special = source.type === "group-database-indexes" || ((dbType === "oracle" || dbType === "oceanbase-oracle") && (source.type === "group-types" || source.type === "group-triggers"));
            if (nativeBatch && types && !special && source.database !== undefined && !source.linkedServer) {
              const hasMore = [...(source.children ?? []), ...(source.hiddenChildren ?? [])].some((child) => child.type === "load-more" && !child.loadMore?.pagedList);
              if (isTreeNodeChildrenLoaded(source.id) && source.objectCount !== undefined && !source.oracleNavigationStatus && !hasMore) continue;
              const tables = dbType !== "oracle" && types.every((type) => type === "TABLE" || type === "VIEW" || type === "MATERIALIZED_VIEW");
              const filter = effectiveTableNameFilterForNode(source, activeTableNameFilterForScope({ connectionId, database: source.database, schema: source.schema, nodeKind: source.type, catalog: source.catalog }));
              // MySQL-compatible services can expose only some information_schema sources.
              const sourceKind = dbType === "mysql" && !tables ? source.type : undefined;
              const key = JSON.stringify([source.database, source.schema, source.catalog, source.linkedServer, source.linkedCatalog, source.linkedSchema, tables, filter, sourceKind]);
              const batch = batches.get(key) ?? { sources: [], tables };
              batch.sources.push(source);
              batches.set(key, batch);
            } else enqueuePage(source);
          }
        } else if (
          node.type === "connection" ||
          node.type === "schema" ||
          node.type === "database" ||
          node.type === "doris-catalog" ||
          node.type === "connection-group" ||
          node.type === "linked-server-root" ||
          node.type === "linked-server" ||
          node.type === "linked-server-catalog" ||
          node.type === "linked-server-schema"
        )
          visit(node.children ?? []);
      }
    };
    visit(onlySources ? [root] : projectRelationalNavigationTree([root], true));
    for (const batch of batches.values()) {
      const pending = preloadRelationalDirectory(batch.sources, batch.tables, valid, force);
      if (pending) firstPages.push(pending);
    }
    return Promise.all(firstPages).then(() => undefined);
  }
  const relationalNavigationPendingInitialization = new Set<string>();
  function scheduleRelationalNavigationInitialization(connectionId: string) {
    // Callers that just awaited connect can start opening the tree before the
    // background preload, so both can use the same metadata request.
    setTimeout(() => {
      void initializeRelationalNavigation(connectionId).catch(() => undefined);
    }, 0);
  }

  async function initializeRelationalNavigation(connectionId: string) {
    const config = getConfig(connectionId);
    if (!config || databaseManifestEntry(effectiveDatabaseTypeForConnection(config))?.specializedSurface || !connectedIds.value.has(connectionId) || isConnectionClosedByUser(connectionId)) return;
    const root = findConnectionNode(connectionId);
    if (!root) return;
    const rootLoad = metadataLoadCoordinator.inFlightPromise({ kind: "connection-databases", connectionId, driverProfile: metadataDriverProfile(config) });
    if (rootLoad) {
      void rootLoad.then(() => initializeRelationalNavigation(connectionId)).catch(() => undefined);
      return;
    }
    if (root.isLoading) {
      relationalNavigationPendingInitialization.add(connectionId);
      return;
    }
    const generation = metadataGenerationFor(connectionId);
    const valid = () => connectedIds.value.has(connectionId) && !isConnectionClosedByUser(connectionId) && generation === metadataGenerationFor(connectionId);
    if (relationalNavigationDiscovery.get(root.id) !== relationalNavigationDiscoveryToken(root)) await loadDatabases(connectionId, { connectedOnly: true, background: true, force: true });
    if (!valid()) return;
    if (isSchemaAware(effectiveDatabaseTypeForConnection(config)) && !connectionUsesVisibleSchemaFilter(config)) {
      const databases = (root.children ?? []).filter((node) => node.type === "database" && (config.database ? node.database === config.database : true));
      for (const database of databases) {
        if (!valid()) return;
        if (effectiveDatabaseTypeForConnection(config) === "sqlserver") await loadSqlServerDatabaseObjects(connectionId, database.database ?? "", { connectedOnly: true, background: true, force: true });
        else await loadSchemas(connectionId, database.database ?? "", { connectedOnly: true, background: true, force: true });
      }
    }
    if (!valid()) return;
    const visit = async (nodes: readonly TreeNode[]) => {
      for (const node of nodes) {
        if (!valid()) return;
        if (node.type === "relational-scope" && node.relationalNavigationContainer && node.relationalNavigationSelection) await changeRelationalNavigationSelection(node.relationalNavigationContainer, node.relationalNavigationSelection, false);
        else if (node.type === "connection" || node.type === "database" || node.type === "doris-catalog" || node.type === "connection-group") await visit(node.children ?? []);
      }
    };
    await visit(projectRelationalNavigationTree([root]));
    if (valid()) preloadRelationalNavigation(connectionId);
  }
  function relationalNavigationSourceNodes(node: TreeNode): TreeNode[] {
    return (node.relationalNavigationSources ?? []).flatMap((id) => {
      const source = findNode(treeNodes.value, id);
      return source ? [source] : [];
    });
  }
  async function loadRelationalNavigationGroup(node: TreeNode, force = false) {
    let firstError: unknown;
    const refreshed = new Map<string, Set<string>>();
    for (const source of relationalNavigationSourceNodes(node)) {
      if (!source.connectionId || !connectedIds.value.has(source.connectionId)) return;
      if (force && usesNativeRelationalDirectory(getConfig(source.connectionId)) && !source.linkedServer && objectTypesForGroupNode(source.type, effectiveDatabaseTypeForConnection(getConfig(source.connectionId))) && !sidebarSearchQuery.value) {
        clearLoadedChildrenCache(source.id, { deletePersisted: false, skipMetadataInvalidation: true });
        treeNodeLoads.invalidatePrefix(source.id);
        completeRelationalDirectories.delete(source.id);
        source.objectCount = undefined;
        source.oracleNavigationStatus = { kind: "unknown", reason: "" };
        const ids = refreshed.get(source.connectionId) ?? new Set<string>();
        ids.add(source.id);
        refreshed.set(source.connectionId, ids);
        continue;
      }
      const directory = !force && !sidebarSearchQuery.value ? relationalDirectoryPages.get(source.id) : undefined;
      if (directory?.isCurrent(source.id)) {
        await relationalNavigationQueue.enqueue(directory.key, directory.read, true);
        continue;
      }
      if (!force && isTreeNodeChildrenLoaded(source.id)) continue;
      const load = async () => {
        if (!source.connectionId || !connectedIds.value.has(source.connectionId)) return;
        await loadObjectGroupFirstPage(source, { force });
      };
      try {
        if (force) await load();
        else await relationalNavigationQueue.enqueue(JSON.stringify([source.connectionId, metadataGenerationFor(source.connectionId), source.id, source.catalog, source.linkedServer, source.linkedCatalog, source.linkedSchema, 0, activeTreeLoadSearchFilter()]), load, true);
        if (force) {
          const ids = refreshed.get(source.connectionId) ?? new Set<string>();
          ids.add(source.id);
          refreshed.set(source.connectionId, ids);
        }
      } catch (error) {
        firstError ??= error;
      }
    }
    for (const [connectionId, ids] of refreshed) {
      await preloadRelationalNavigation(connectionId, ids, force && usesNativeRelationalDirectory(getConfig(connectionId)));
      if (!connectedIds.value.has(connectionId)) continue;
      for (const id of ids) {
        const status = findNode(treeNodes.value, id)?.oracleNavigationStatus;
        if (status?.kind === "error" || status?.kind === "denied") firstError ??= new Error(status.reason);
      }
    }
    if (firstError) throw firstError;
  }
  const sidebarDatabaseStorageCache = new MetadataResultCache<DatabaseStorageInfo[]>({
    ttlMs: SIDEBAR_DATABASE_STORAGE_CACHE_TTL_MS,
    maxEntries: SIDEBAR_DATABASE_STORAGE_CACHE_MAX_ENTRIES,
  });
  const sidebarDatabaseStorageInFlight = new Map<string, Promise<DatabaseStorageInfo[]>>();
  const sidebarTableStorageCache = new MetadataResultCache<ObjectStatistics[]>({
    ttlMs: SIDEBAR_DATABASE_STORAGE_CACHE_TTL_MS,
    maxEntries: SIDEBAR_TABLE_STORAGE_CACHE_MAX_ENTRIES,
  });
  const sidebarTableStorageInFlight = new Map<string, Promise<ObjectStatistics[]>>();
  const pinnedTreeNodeOrder = ref<string[]>([]);
  const pinnedTreeNodeIds = ref<Set<string>>(new Set());
  const activePinnedTreeNodeReorderKey = ref<string | null>(null);
  let pinnedTreeNodePersistQueue: Promise<void> = Promise.resolve();
  const connectedIds = ref<Set<string>>(new Set());
  watch(
    () => Object.fromEntries([...connectedIds.value].map((connectionId) => [connectionId, relationalNavigationSelectionSnapshot(connectionId)])),
    (current, previous) => {
      for (const [id, page] of relationalDirectoryPages) {
        const connectionId = JSON.parse(page.key)[0] as string;
        if (current[connectionId] === undefined || current[connectionId] !== previous[connectionId]) relationalDirectoryPages.delete(id);
      }
      relationalNavigationQueue.cancel((key) => {
        const connectionId = JSON.parse(key)[0] as string;
        return current[connectionId] === undefined || current[connectionId] !== previous[connectionId];
      });
      for (const [id, directory] of completeRelationalDirectories) if (!directory.current()) completeRelationalDirectories.delete(id);
    },
    { flush: "sync" },
  );
  /**
   * 本会话内被用户**显式关闭**（侧栏「关闭连接」/「关闭选中的 N 个连接」/「关闭所有活跃
   * 连接」/「断开并忘记本次密码」）且此后尚未重新连接的连接。
   *
   * 存在的理由：`ensureConnected` 只区分"已连接 / 未连接"，没有"用户主动关掉了"这一态，
   * 于是任何被动唤醒（页签重新挂载/激活、工具栏与面板预取下拉选项、插件页签的 silent
   * self-heal）都会把用户刚关掉的连接偷偷连回来。
   *
   * 语义边界（改动这里前先读）：
   * - 只被 `skipIfClosedByUser` 的被动唤醒消费；用户主动入口——点侧栏连接节点、按 Run /
   *   EXPLAIN、打开表数据或查询页签、「重新连接」按钮——一律照常连接，并顺手清掉标记。
   * - 系统侧断开不写标记（插件页签关闭释放连接、改密码后的重连退役、删除连接），它们
   *   不该让后续的用户动作变哑。
   * - 仅内存：页面刷新或重启后自然清空，恢复流程（dbx-plugin-ssh#144 的页签自愈）照旧生效。
   */
  const userClosedConnectionIds = ref<Set<string>>(new Set());
  const etcdAccessCapabilities = ref<Record<string, EtcdAccessCapabilities>>({});
  const etcdAccessCapabilityGenerations = new Map<string, number>();
  const etcdAccessCapabilityLoads = new Map<string, Promise<EtcdAccessCapabilities>>();
  const identifierQuotes = ref(new Map<string, string>());
  const identifierQuoteLoads = new Map<string, Promise<string | undefined>>();
  /** Per-database compatibility mode (key `${connectionId}\u0000${database}`),
   * decoupled from sidebar tree-node lifecycle so editor parsing and sidebar
   * capabilities stay correct before/independent of database-tree rendering. */
  const databaseCompatibilityModes = ref<Record<string, string>>({});
  const databaseCompatibilityRefreshes = new Map<string, Promise<void>>();
  const lastConnectionHealthCheckAt = ref<Record<string, number>>({});
  const connectionHealthChecks = new Map<string, { revision: number; promise: Promise<boolean> }>();
  /** Per pool-target timestamp of the last successful driver/pool warm-up (see
   * `warmConnection`). Fire-and-forget: a skipped warm-up only means the pool is
   * created by the first real request instead. */
  const lastConnectionPrewarmAt = ref<Record<string, number>>({});
  const connectionPrewarmInFlight = new Map<string, Promise<void>>();
  const agentDrivers = ref<AgentDriverInstallState[]>([]);
  let agentDriversRefreshPromise: Promise<void> | null = null;
  let localAgentDriversRefreshPromise: Promise<void> | null = null;
  const loadedTreeNodeChildrenIds = ref<Set<string>>(new Set());
  /** Simple-mode database/schema nodes loaded successfully with zero objects (not refresh stale shells). */
  const confirmedEmptyTreeNodeIds = ref<Set<string>>(new Set());
  const connectionErrors = ref<Record<string, string>>({});
  const connectingIds = ref<Set<string>>(new Set());
  const editingConnectionId = ref<string | null>(null);
  const editingVisibleSchemaDatabase = ref<string | undefined>(undefined);
  const newConnectionGroupId = ref<string | null>(null);
  const completionTablesCache = ref<Record<string, SqlCompletionTable[]>>({});
  const completionObjectsCache = ref<Record<string, SqlCompletionObject[]>>({});
  const completionColumnsCache = ref<Record<string, ColumnInfo[]>>({});
  const completionForeignKeysCache = ref<Record<string, ForeignKeyInfo[]>>({});
  const completionDatabasesCache = ref<Record<string, string[]>>({});
  const primaryVisibleObjectNames = ref<Record<string, string[]>>({});
  const sqlServerCompletionContextCache = ref<Record<string, SqlServerCompletionContext>>({});
  const elasticsearchCompletionIndicesCache = ref<Record<string, string[]>>({});
  const elasticsearchCompletionFieldsCache = ref<Record<string, ElasticsearchCompletionField[]>>({});
  const redisCompletionKeysCache = ref<Record<string, string[]>>({});
  const redisCommandDocsCache = ref<Record<string, RedisCommandDocumentation[]>>({});
  const redisCommandDocsCacheGeneration = new Map<string, number>();
  const mongoCompletionCollectionsCache = ref<Record<string, string[]>>({});
  const mongoCompletionFieldsCache = ref<Record<string, MongoCompletionField[]>>({});
  const mongoCompletionIndexesCache = ref<Record<string, MongoCompletionIndex[]>>({});
  const soqlCompletionObjectsCache = ref<Record<string, SoqlCompletionObject[]>>({});
  const soqlCompletionFieldsCache = ref<Record<string, SoqlCompletionField[]>>({});
  // One entry per connection: the authenticated Salesforce user never changes for
  // the life of a connection (token refreshes reuse the same identity).
  const salesforceCurrentUserCache = ref<Record<string, SalesforceCurrentUser>>({});
  const schemaListCache = ref<Record<string, string[]>>({});
  const sidebarSearchQuery = ref("");
  const sidebarTableSearchQueries = ref<Record<string, string>>({});
  type SidebarTableSearchIndexCacheEntry = { entries: TableInfo[] | null; stale: boolean; staleAt: number };
  // Cached indexes are published immediately, then ordinary global search can
  // revalidate them in the background. Keep resolved values and in-flight
  // reads here so typing does not reread SQLite or duplicate cache reads.
  const sidebarTableSearchIndexCache = new Map<string, SidebarTableSearchIndexCacheEntry>();
  const sidebarTableSearchIndexInFlight = new Map<string, Promise<SidebarTableSearchIndexCacheEntry>>();
  const sidebarTableSearchBuildingScopes = new Map<string, SidebarTableSearchIndexScope>();
  const sidebarTableSearchIndexConnectionGenerations = new Map<string, number>();
  // A removed id stays blocked until a replacement config is added, so a read
  // that started during deletion cannot repopulate memory for an id that may be reused.
  const sidebarTableSearchIndexDeletedConnections = new Set<string>();
  const sidebarTableSearchIndexScopeGenerations = new Map<string, number>();
  const sidebarTableSearchIndexPersistenceQueues = new Map<string, Promise<void>>();
  const sidebarTableCommentUpdate = ref<SidebarTableCommentUpdate | null>(null);
  const sidebarTableCommentUpdates = createSidebarTableCommentUpdates();
  const sidebarTableSearchIndexInvalidation = ref<{
    revision: number;
    scopes: Array<SidebarRegexScopeIdentity & { parentNodeId: string }>;
  }>({ revision: 0, scopes: [] });
  let sidebarTableSearchIndexManifest: TableSearchIndexManifestEntry[] | null = null;
  let sidebarTableSearchIndexManifestInFlight: Promise<TableSearchIndexManifestEntry[]> | null = null;
  let sidebarTableSearchIndexManifestWriteQueue: Promise<void> = Promise.resolve();
  const sidebarTableNameFilters = ref<Record<string, TableNameFilter>>(loadSidebarTableNameFilters());
  const sidebarTableNameFilterRevisions = new Map<string, number>();
  const completionTableIndex = new Map<string, { touched: number; tables: SqlCompletionTable[] }>();
  const dorisCompletionTableLists = new Map<string, { touched: number; tables: SqlCompletionTable[] }>();
  const completionObjectIndex = new Map<string, { touched: number; objects: SqlCompletionObject[] }>();
  const completionColumnIndex = new Map<string, { touched: number; columns: SqlCompletionColumn[] }>();
  const completionColumnPrefixIndex = new Map<string, { touched: number; columns: SqlCompletionColumn[]; complete: boolean }>();
  const completionForeignKeyIndex = new Map<string, { touched: number; foreignKeys: SqlCompletionForeignKey[] }>();
  const completionInFlight = new Map<string, { promise: Promise<unknown>; requests: Set<Promise<unknown>>; observers: Set<CompletionRemoteObserver> }>();
  const editorCompletionCaches = createEditorCompletionCachePool();
  const completionCacheRevisions = ref<Record<string, number>>({});
  const schemaChoiceRevisions = ref<Record<string, number>>({});
  const completionMetadataLimiter = new MetadataTaskLimiter(COMPLETION_METADATA_CONCURRENCY, (event) => {
    console.debug("[DBX][completion-metadata:limit]", event);
  });
  const transferSource = ref<{
    connectionId: string;
    database: string;
    catalog?: string;
    schema?: string;
    tables?: string[];
    views?: string[];
    targetConnectionId?: string;
    targetDatabase?: string;
    targetSchema?: string;
  } | null>(null);
  const schemaDiffSource = ref<{ connectionId: string; database: string; schema?: string; selectedRoutines?: string[]; preferredResultTab?: "tables" | "routines" } | null>(null);

  const dataCompareSource = ref<{
    connectionId: string;
    database: string;
    schema?: string;
    tableName?: string;
  } | null>(null);
  const sqlFileSource = ref<{ connectionId: string; database: string; schema?: string; filePath?: string; preview?: SqlFilePreview } | null>(null);
  const diagramSource = ref<{
    connectionId: string;
    database: string;
    schema?: string;
    catalog?: string;
    tableName?: string;
    tableNames?: string[];
  } | null>(null);
  const docsSource = ref<{
    connectionId: string;
    database: string;
    schema?: string;
    tableName?: string;
  } | null>(null);
  const dataDictionarySource = ref<{
    connectionId: string;
    database: string;
    schema?: string;
    tableNames?: string[];
  } | null>(null);
  const tableImportSource = ref<{
    connectionId: string;
    database: string;
    schema?: string;
    tableName?: string;
  } | null>(null);
  const mongoDatabaseDumpSource = ref<{ connectionId: string; database: string; mode: "dump" | "restore" } | null>(null);
  const damengDumpSource = ref<{ connectionId: string; database: string; mode: "export" | "import" } | null>(null);
  const oracleDatapumpSource = ref<{ connectionId: string; database: string; mode: "export" | "import" } | null>(null);
  const mongoImportSource = ref<{
    connectionId: string;
    database: string;
    collection: string;
  } | null>(null);
  const mongoImportCompleted = ref<{
    connectionId: string;
    database: string;
    collection: string;
    at: number;
  } | null>(null);
  const tableDataGenerateSource = ref<{
    connectionId: string;
    database: string;
    schema?: string;
    tableName: string;
  } | null>(null);
  const fieldLineageSource = ref<{
    connectionId: string;
    databaseType?: DatabaseType;
    database: string;
    schema?: string;
    tableName: string;
    columnName: string;
  } | null>(null);
  const databaseSearchSource = ref<{
    connectionId: string;
    database: string;
    schema?: string;
  } | null>(null);
  const databaseExportSource = ref<{
    connectionId: string;
    database: string;
    schema?: string;
    tableName?: string;
    tableNames?: string[];
    /** Typed object browser selection; the dialog exports exactly these objects. */
    objects?: api.DatabaseExportSelectedObject[];
    allDatabases?: boolean;
  } | null>(null);
  const sidebarLayout = ref<SidebarLayout>(emptyLayout());
  const sidebarLayoutJson = computed(() => JSON.stringify(sidebarLayout.value));
  const tableVGroupLayouts = ref<Record<string, TableVGroupLayout>>({});
  /** Child lists too large for the tree, by parent node id; only their projected page lives in treeNodes. */
  const pagedTreeLists = new Map<string, PagedTreeList>();
  /** The sidebar search as a label predicate, so hidden matches can be mounted. */
  let pagedTreeSearch: ((label: string) => boolean) | null = null;
  /** Children brought into view past the page, by parent node id: located, created, or new since the previous list. */
  const requestedPagedTreeNodeIds = new Map<string, Set<string>>();
  /** Requests for children of a list that is not loaded yet (a created database, a page restored from cache), consumed by the next load. */
  const pendingPagedTreeRequests = new Map<string, Array<(node: TreeNode) => boolean>>();
  const lastDataGripFallbackUsernamesCount = ref(0);
  /** Recovered SQLark passwords and skipped connection diagnostics from the last SQLark import. */
  const lastSqlarkImportStats = ref<{
    passwords: number;
    skipped: number;
    skippedSsh: Array<{ name: string; reason: "missing" | "incomplete" | "unreadable" }>;
  }>({ passwords: 0, skipped: 0, skippedSsh: [] });
  const dirtyTableVGroupScopeKeys = new Set<string>();
  let tableVGroupPersistTimer: ReturnType<typeof setTimeout> | null = null;
  const connectionGroupPaths = computed(() => buildConnectionGroupPathMap(sidebarLayout.value));
  const connectionGroupOptions = computed(() => connectionGroupDestinationRows(sidebarLayout.value));
  const selectedConnectionGroupId = computed(() => {
    const selectedNodeId = selectedTreeNodeId.value;
    const selectedNode = selectedNodeId ? findNode(treeNodes.value, selectedNodeId) : null;
    return connectionGroupIdForSelection(sidebarLayout.value, selectedNodeId, selectedNode?.connectionId);
  });
  let layoutPersistTimer: ReturnType<typeof setTimeout> | null = null;
  let sidebarLayoutSyncTimer: ReturnType<typeof setInterval> | null = null;
  let sidebarLayoutSyncInFlight = false;
  let sidebarLayoutPersistInFlight: Promise<void> | null = null;
  /** Keep polling paused until all deletion writes and recovery have settled. */
  const sidebarLayoutDeletionEdits = new Set<Set<string>>();
  /** Tail of the save chain: writes must land in the order they were issued. */
  let sidebarLayoutSaveChain: Promise<unknown> = Promise.resolve();
  /** Issued writes, so a stale snapshot never retries over a newer edit. */
  let sidebarLayoutSaveVersion = 0;
  /** JSON of the layout we know the storage holds. Anything else in memory is an
   *  unsaved local edit, and a poll that reads the old row must not revert it. */
  let sidebarLayoutPersisted: string | null = null;
  /** Bumped by every local edit, persist and adoption. A poll that started in an
   *  older revision is discarded instead of reverting what changed meanwhile. */
  let sidebarLayoutRevision = 0;
  let sidebarLayoutSyncTarget: Window | null = null;
  let sidebarLayoutSyncDocument: Document | null = null;
  let sidebarLayoutSyncTick: (() => void) | null = null;
  const staleTreeRefreshIds = new Set<string>();
  const activeTreeRefreshGenerations = new Map<string, number>();
  let nextTreeRefreshGeneration = 0;
  const metadataLoadCoordinator = new MetadataLoadCoordinator((event) => {
    console.debug("[DBX][metadata-load:coordinator]", event);
  });
  const metadataListPageCache = new MetadataResultCache<MetadataListPageResult>({
    ttlMs: METADATA_LIST_PAGE_CACHE_TTL_MS,
    maxEntries: METADATA_LIST_PAGE_CACHE_MAX_ENTRIES,
  });
  const sidebarObjectSearchRevision = ref(0);
  /** Set while setChildren discards shells; invalidations then defer to one revision bump. */
  let sidebarObjectSearchRevisionBatchDepth = 0;
  let sidebarObjectSearchRevisionBumpPending = false;
  const metadataTraceLogger: MetadataLoadTraceLogger = (event) => {
    console.debug("[DBX][metadata-load:trace]", event);
  };
  const connectInFlight = new Map<string, Promise<void>>();
  // 自动重连冷却：连接 id -> 冷却截止时间（Unix 毫秒）与最近一次失败。
  // 只拦「自动/被动」重连；connect() 与 forceReconnect 会清掉它。
  const automaticReconnectBlockedUntil = new Map<string, number>();
  const automaticReconnectBlockedError = new Map<string, unknown>();
  const automaticReconnectFailureCount = new Map<string, number>();
  const disconnectInFlight = new Map<string, Promise<void>>();
  const credentialCloseInFlight = new Map<string, Promise<void>>();
  const disconnectInFlightScoped = new Map<string, boolean>();
  const passwordChangeReconnectRequired = new Map<string, "retiring" | "ready">();
  const cancelDisconnectInFlight = new Map<string, Promise<void>>();
  const activeLocalConnectionAttempts = new Map<string, number>();
  const cancelledLocalConnectionAttempts = new Map<string, Set<number>>();
  const successfulLocalConnectionAttempts = new Map<string, number>();
  const connectionStateRevisions = new Map<string, number>();
  // 每个连接最近一次「建立会话」的本地墙钟时间（Unix 毫秒）。用于识别后端空闲自动断开
  // 事件的迟到：若连接时间晚于事件里的 `closedAtMs`，说明事件描述的是上一个会话。
  const connectionConnectedAtMs = new Map<string, number>();
  const sharedConnectionStateRequests = new Map<string, number>();
  const connectionErrorRevisions = new Map<string, number>();
  const connectionPasswordSaveErrors = new Set<string>();
  const tableListSourceRevisions = new Map<string, number>();
  // TDengine and native PostgreSQL reuse persisted snapshots without a background
  // refresh. Keep invalidation/write ordering explicit; these maps hold no trees.
  const reusableTreeCacheRevisions = new Map<string, number>();
  const reusableTreeCacheSavedRevisions = new Map<string, number>();
  const reusableTreeCacheWrites = new Map<string, Promise<void>>();
  const treeNodeLoads = new TreeNodeLoadRegistry();
  // Indexed hits may exist outside the loaded table page. Their details belong
  // to the current search and must not change the paginated tree or its cache.
  const sidebarSearchDetailTables = reactive(new Map<string, TreeNode>());
  const sidebarSearchDetailLoads = new WeakMap<TreeNodeLoadHandle, TreeNode>();
  const filteredObjectGroupChildrenIds = new Set<string>();
  // A remote sidebar search swaps an object group's children for a filtered
  // projection. The pre-search children — including extra pages the user loaded
  // through "load more" — are captured here so clearing the query restores the
  // browsing state instead of silently dropping those pages back to page one.
  const filteredObjectGroupChildrenSnapshots = new Map<string, { children: TreeNode[]; objectCount?: number }>();
  const primaryVisibleObjectRefreshInFlight = new Set<string>();
  let nextLocalConnectionAttempt = 0;
  let beforeConnectHandler: BeforeConnectHandler | null = null;
  let initFromDiskPromise: Promise<void> | null = null;

  // Loading/stale ownership stays on TreeNodeLoadRegistry (per-node generation), not the
  // coordinator: many specialty loaders bypass runTreeMetadataLoad, and coordinator would
  // otherwise need TreeNode/connected awareness. Keep coordinator for scope dedupe only.
  // connectionStateRevision remains for disconnect/error cleanup; reconnect also invalidates
  // tree loads via bump → treeNodeLoads.invalidateConnection.
  function runTreeMetadataLoad<T>(scope: MetadataScopeInput, task: () => Promise<T>, options?: LoadTreeOptions): Promise<T> {
    return metadataLoadCoordinator.run(scope, task, { force: options?.force, kind: scope.kind });
  }

  async function loadCachedMetadataListPage<T extends MetadataListPageResult>(scope: MetadataScopeInput, load: () => Promise<T>, options?: { force?: boolean; isCurrent?: () => boolean }): Promise<T> {
    const trace = createMetadataLoadTrace(scope);
    if (!options?.force) {
      const cached = metadataListPageCache.get(scope);
      if (cached) {
        logMetadataLoadTrace(metadataTraceLogger, trace, "cache-hit", {
          cacheStatus: cached.stale ? "stale" : "hit",
          resultCount: cached.value.length,
          stale: cached.stale,
        });
        return cached.value as T;
      }
    }

    logMetadataLoadTrace(metadataTraceLogger, trace, "cache-miss", { cacheStatus: options?.force ? "refresh" : "miss", force: options?.force === true });
    const errorRevision = connectionErrorRevision(scope.connectionId);
    const guarded = scope.extra?.exactIdentity === true || scope.kind === "relational-directory-page" || scope.kind === "database-schema-infos";
    const exactConfig = guarded && scope.connectionId ? getConfig(scope.connectionId) : undefined;
    const exactFingerprint = exactConfig ? connectionConfigFingerprint(exactConfig) : undefined;
    const result = await load();
    if (guarded && scope.connectionId) {
      const currentConfig = getConfig(scope.connectionId);
      if (
        scope.extra?.connectionRevision !== connectionStateRevision(scope.connectionId) ||
        scope.extra?.metadataGeneration !== metadataGenerationFor(scope.connectionId, scope.database ?? undefined) ||
        !currentConfig ||
        exactFingerprint !== connectionConfigFingerprint(currentConfig) ||
        options?.isCurrent?.() === false
      )
        return result;
    }
    clearConnectionErrorIfUnchanged(scope.connectionId, errorRevision);
    metadataListPageCache.set(scope, result);
    logMetadataLoadTrace(metadataTraceLogger, trace, "done", {
      cacheStatus: options?.force ? "refresh" : "miss",
      resultCount: result.length,
      force: options?.force === true,
    });
    return result;
  }

  async function readSharedSchemaInfos(connectionId: string, database: string, force = false, systemSchemasOverride?: boolean, freshOnly = false, onRemote?: CompletionRemoteObserver): Promise<SchemaInfo[]> {
    const key = `${connectionId}:${database}`;
    if (force) invalidateCompletionSchemaChoices(connectionId, database, { keepVisibleOptions: true });
    const config = getConfig(connectionId);
    const fingerprint = config ? connectionConfigFingerprint(config) : undefined;
    const configuredSystemSchemas = config?.show_system_schemas === true;
    const showSystemSchemas = systemSchemasOverride ?? true;
    const revision = schemaChoiceRevision(connectionId, database);
    const generation = metadataGenerationFor(connectionId, database);
    const connectionRevision = connectionStateRevision(connectionId);
    const isCurrent = () => {
      const currentConfig = getConfig(connectionId);
      return (
        revision === schemaChoiceRevision(connectionId, database) &&
        generation === metadataGenerationFor(connectionId, database) &&
        connectionRevision === connectionStateRevision(connectionId) &&
        configuredSystemSchemas === (currentConfig?.show_system_schemas === true) &&
        fingerprint === (currentConfig ? connectionConfigFingerprint(currentConfig) : undefined)
      );
    };
    const scope = metadataListCacheScope({ kind: "database-schema-infos", connectionId, database, extra: { connectionRevision, metadataGeneration: generation, completionRevision: revision, configFingerprint: fingerprint ?? "", showSystemSchemas, configuredSystemSchemas } });
    const read = (track: TrackCompletionRequest) => {
      const cached = metadataListPageCache.get(scope, { allowStale: !freshOnly });
      if (cached) return Promise.resolve(cached.value as SchemaInfo[]);
      return loadCachedMetadataListPage<SchemaInfo[]>(scope, () => track(withMetadataLoadTimeout(connectionId, api.listSchemaInfos(connectionId, database, showSystemSchemas), "schemas")), {
        isCurrent,
      });
    };
    const infos = await withCompletionInFlight(`${key}:schema-infos:${JSON.stringify(scope)}`, read, undefined, onRemote);
    if (isCurrent() && showSystemSchemas) {
      schemaListCache.value[key] = infos.map((schema) => schema.name);
      evictOldestCacheEntries(schemaListCache.value, COMPLETION_CACHE_MAX);
    }
    return infos;
  }

  function needsPersistentSchemaMigration(config: ConnectionConfig | undefined, database: string): boolean {
    return !!config && !config.one_time && !ephemeralConnectionIds.has(config.id) && !isDraftVisibleSchemasConnectionId(config.id) && schemaVisibilityNeedsMigration(config, database);
  }

  async function readVisibleSchemaSelection(connectionId: string, database: string, force = false, freshOnly = false) {
    const initial = getConfig(connectionId);
    if (!initial) throw new Error("Connection not found");
    const fingerprint = connectionConfigFingerprint(initial);
    const generation = metadataGenerationFor(connectionId, database);
    const revision = connectionStateRevision(connectionId);
    const schemaRequest = readSharedSchemaInfos(connectionId, database, force, true, freshOnly);
    const isCurrent = () => {
      const current = getConfig(connectionId);
      return !!current && fingerprint === connectionConfigFingerprint(current) && generation === metadataGenerationFor(connectionId, database) && revision === connectionStateRevision(connectionId);
    };
    const infos = await schemaRequest;
    if (!isCurrent()) throw new Error(SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE);
    const oracleMaintainedSchemas = await readOracleMaintainedSchemas(connectionId, database, force, false);
    if (!isCurrent()) throw new Error(SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE);
    const names = infos.map((schema) => schema.name);
    const databaseType = effectiveDatabaseTypeForConnection(initial);
    const systemNames = new Set(names.filter((name) => (oracleMaintainedSchemas ? oracleMaintainedSchemas.has(name) : isSystemSchemaName(databaseType, name))));
    if (needsPersistentSchemaMigration(getConfig(connectionId), database)) {
      await runConnectionConfigWrite(connectionId, async () => {
        if (!isCurrent()) throw new Error(SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE);
        const current = getConfig(connectionId)!;
        if (!needsPersistentSchemaMigration(current, database)) return;
        const schema_visibility = migrateSchemaVisibility(current, database, names, systemNames);
        await persistConnections([{ ...current, schema_visibility }]);
        if (!isCurrent()) throw new Error(SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE);
        connections.value = connections.value.map((connection) => (connection.id === connectionId ? { ...connection, schema_visibility } : connection));
      });
    }
    if (!isCurrent()) throw new Error(SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE);
    const visibleNames = filterSchemaNamesForConnection(names, getConfig(connectionId), database, { oracleMaintainedSchemas });
    return { infos, names, systemNames, visibleNames, oracleMaintainedSchemas };
  }

  async function listNavigationSchemaChoices(connectionId: string, database: string, showSystemSchemas: boolean, force = false): Promise<string[]> {
    const config = getConfig(connectionId);
    if (!config) return [];
    const fingerprint = connectionConfigFingerprint(config);
    const generation = metadataGenerationFor(connectionId, database);
    const revision = connectionStateRevision(connectionId);
    const schemaRequest = readSharedSchemaInfos(connectionId, database, force, showSystemSchemas);
    const choices = schemaChoiceRevision(connectionId, database);
    const [infos, oracleMaintainedSchemas] = await Promise.all([schemaRequest, readOracleMaintainedSchemas(connectionId, database, force, showSystemSchemas)]);
    const current = getConfig(connectionId);
    if (!current || fingerprint !== connectionConfigFingerprint(current) || generation !== metadataGenerationFor(connectionId, database) || revision !== connectionStateRevision(connectionId) || choices !== schemaChoiceRevision(connectionId, database))
      throw new Error(SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE);
    return filterSchemaNamesForVisiblePicker(
      infos.map((schema) => schema.name),
      current,
      { showSystemSchemas, oracleMaintainedSchemas },
    );
  }

  function startEditing(id: string, options?: { visibleSchemaDatabase?: string }) {
    if (editingConnectionId.value === id) return;
    editingVisibleSchemaDatabase.value = options?.visibleSchemaDatabase;
    editingConnectionId.value = id;
  }

  function stopEditing() {
    editingConnectionId.value = null;
    editingVisibleSchemaDatabase.value = undefined;
  }

  function startCreatingConnectionInGroup(groupId: string) {
    stopEditing();
    newConnectionGroupId.value = groupId;
  }

  function stopCreatingConnectionInGroup() {
    newConnectionGroupId.value = null;
  }

  const configById = computed(() => new Map(connections.value.map((c) => [c.id, c])));

  function getConfig(connectionId: string) {
    return configById.value.get(connectionId);
  }

  function getEtcdAccessCapabilities(connectionId: string): EtcdAccessCapabilities {
    const config = getConfig(connectionId);
    if (config?.db_type !== "etcd") return unrestrictedEtcdAccess;
    const username = config.username?.trim() || "";
    // Only an explicitly configured root user can be trusted before probing
    // the server. Anonymous and certificate connections may still target an
    // auth-enabled cluster, so keep privileged controls hidden until the
    // agent reports the effective identity and authentication status.
    if (username === "root") return unrestrictedEtcdAccess;
    return etcdAccessCapabilities.value[connectionId] ?? (config.driver_profile === "etcd-v2" ? fallbackEtcdV2Access : restrictedEtcdAccess);
  }

  function canWriteEtcdKey(connectionId: string, key: string, keyBytes?: api.KvValue | null): boolean {
    const access = getEtcdAccessCapabilities(connectionId);
    if (!access.writable) return false;
    if (access.writePermissions === null) return true;
    return etcdPermissionsAllowKey(access.writePermissions, keyBytes ?? { encoding: "utf8", data: key });
  }

  async function resolveEtcdAccessCapabilities(connectionId: string, config: ConnectionConfig | undefined): Promise<EtcdAccessCapabilities> {
    const username = config?.username?.trim() || "";
    if (username === "root") return unrestrictedEtcdAccess;
    // The v2 auth API cannot resolve the identity behind the active HTTP
    // connection. Query an explicitly configured user, while anonymous v2
    // connections retain their historical Key access and rely on the server
    // as the authorization boundary.
    if (config?.driver_profile === "etcd-v2" && !username) return fallbackEtcdV2Access;
    // An empty user asks the agent for the authenticated identity. This also
    // covers client-certificate CN authentication without duplicating X.509
    // parsing in the UI.
    const userParams = config?.driver_profile === "etcd-v2" ? { user: username } : {};
    const user = await api.etcdAuthCall<api.EtcdAuthUserDetail>(connectionId, "user_get", userParams);
    if (user.authEnabled === false) return unrestrictedEtcdAccess;
    if (user.roles.includes("root")) return unrestrictedEtcdAccess;
    const roles = await Promise.all(user.roles.map((role) => api.etcdAuthCall<api.EtcdAuthRoleDetail>(connectionId, "role_get", { role })));
    const writePermissions = roles.flatMap((role) => role.permissions.filter((permission) => permission.access === "write" || permission.access === "readwrite"));
    return {
      admin: false,
      writable: writePermissions.length > 0,
      writePermissions,
    };
  }

  async function ensureEtcdAccessCapabilities(connectionId: string, options: { force?: boolean; verifyHealth?: boolean } = {}): Promise<EtcdAccessCapabilities> {
    const config = getConfig(connectionId);
    if (config?.db_type !== "etcd") return unrestrictedEtcdAccess;
    const cached = etcdAccessCapabilities.value[connectionId];
    if (cached && !options.force) return cached;
    const existing = etcdAccessCapabilityLoads.get(connectionId);
    if (existing) return existing;

    const load = (async () => {
      await ensureConnected(connectionId, { verifyHealth: options.verifyHealth ?? false });
      const currentConfig = getConfig(connectionId);
      if (currentConfig?.db_type !== "etcd") return unrestrictedEtcdAccess;
      const generation = etcdAccessCapabilityGenerations.get(connectionId) ?? 0;
      const configFingerprint = connectionConfigFingerprint(currentConfig);
      let access: EtcdAccessCapabilities;
      try {
        access = await resolveEtcdAccessCapabilities(connectionId, currentConfig);
      } catch {
        // Initial v3 discovery fails closed. Once a capability snapshot has
        // been confirmed, however, a transient Auth RPC failure must not
        // overwrite it and make controls flicker between states.
        // The v2 API cannot discover an implicit current user, so preserve its
        // pre-capability behavior on discovery errors and let etcd authorize
        // each Key mutation. Administrative views remain hidden.
        access = etcdAccessCapabilities.value[connectionId] ?? (currentConfig.driver_profile === "etcd-v2" ? fallbackEtcdV2Access : restrictedEtcdAccess);
      }
      if (generation === (etcdAccessCapabilityGenerations.get(connectionId) ?? 0) && connectedIds.value.has(connectionId) && connectionConfigFingerprint(getConfig(connectionId) ?? currentConfig) === configFingerprint) {
        etcdAccessCapabilities.value = { ...etcdAccessCapabilities.value, [connectionId]: access };
        return access;
      }
      return getEtcdAccessCapabilities(connectionId);
    })();
    etcdAccessCapabilityLoads.set(connectionId, load);
    try {
      return await load;
    } finally {
      if (etcdAccessCapabilityLoads.get(connectionId) === load) etcdAccessCapabilityLoads.delete(connectionId);
    }
  }

  function clearEtcdAccessCapabilities(connectionId: string) {
    etcdAccessCapabilityGenerations.set(connectionId, (etcdAccessCapabilityGenerations.get(connectionId) ?? 0) + 1);
    etcdAccessCapabilityLoads.delete(connectionId);
    if (connectionId in etcdAccessCapabilities.value) {
      const next = { ...etcdAccessCapabilities.value };
      delete next[connectionId];
      etcdAccessCapabilities.value = next;
    }
  }

  function identifierQuoteKey(connectionId: string, database?: string): string {
    return `${connectionId}\u0000${database ?? ""}`;
  }

  function connectionIdentifierQuote(connectionId?: string, database?: string): string | undefined {
    if (!connectionId) return undefined;
    const override = gaussdbIdentifierQuoteOverride(getConfig(connectionId));
    if (override != null) return override;
    return identifierQuotes.value.get(identifierQuoteKey(connectionId, database));
  }

  async function ensureConnectionIdentifierQuote(connectionId: string, database?: string, config = getConfig(connectionId)): Promise<string | undefined> {
    const cached = connectionIdentifierQuote(connectionId, database);
    if (cached !== undefined || !connectionShouldLoadIdentifierQuote(config)) return cached;

    const key = identifierQuoteKey(connectionId, database);
    const existing = identifierQuoteLoads.get(key);
    if (existing) return existing;

    const revision = connectionStateRevision(connectionId);
    const request = database ? api.connectionIdentifierQuote(connectionId, database) : api.connectionIdentifierQuote(connectionId);
    const load = withMetadataLoadTimeout(connectionId, request, "identifier quote")
      .catch(() => undefined)
      .then((quote) => {
        if (identifierQuoteLoads.get(key) !== load || !isCurrentConnectionStateRevision(connectionId, revision)) {
          return connectionIdentifierQuote(connectionId, database);
        }
        if (quote !== undefined) identifierQuotes.value.set(key, quote);
        return quote;
      })
      .finally(() => {
        if (identifierQuoteLoads.get(key) === load) identifierQuoteLoads.delete(key);
      });
    identifierQuoteLoads.set(key, load);
    return load;
  }

  function databaseCompatibilityKey(connectionId: string, database: string): string {
    return `${connectionId}\u0000${database.trim().toLowerCase()}`;
  }

  function databaseCompatibilityModeFromTree(connectionId: string, database: string): string | undefined {
    const wanted = database.trim().toLowerCase();
    const visit = (nodes: readonly TreeNode[]): string | undefined => {
      for (const node of nodes) {
        if (node.connectionId === connectionId && node.type === "database" && node.database?.trim().toLowerCase() === wanted) {
          return node.compatibilityMode?.trim() || undefined;
        }
        const nested = node.children ? visit(node.children) : undefined;
        if (nested) return nested;
      }
      return undefined;
    };
    return visit(treeNodes.value);
  }

  /** Compatibility mode for one database. Live metadata wins over persisted tree data. */
  function databaseCompatibilityMode(connectionId: string | undefined, database: string | undefined): string | undefined {
    if (!connectionId || database == null) return undefined;
    return databaseCompatibilityModes.value[databaseCompatibilityKey(connectionId, database)] ?? databaseCompatibilityModeFromTree(connectionId, database);
  }

  function setDatabaseCompatibilityModesFromDatabases(connectionId: string, databases: readonly { name: string; compatibility_mode?: string | null }[]) {
    if (!connectionId) return;
    const prefix = `${connectionId}\u0000`;
    const next = { ...databaseCompatibilityModes.value };
    // Prune entries for databases that no longer exist on this connection.
    let changed = false;
    for (const key of Object.keys(next)) {
      if (key.startsWith(prefix) && !databases.some((database) => databaseCompatibilityKey(connectionId, database.name.trim()) === key)) {
        delete next[key];
        changed = true;
      }
    }
    for (const database of databases) {
      const name = database.name.trim();
      if (!name) continue;
      const mode = database.compatibility_mode?.trim() || undefined;
      const key = databaseCompatibilityKey(connectionId, name);
      if (mode !== undefined && next[key] !== mode) {
        next[key] = mode;
        changed = true;
      } else if (mode === undefined && key in next) {
        delete next[key];
        changed = true;
      }
    }
    if (changed) databaseCompatibilityModes.value = next;
  }

  /** Ensure the compatibility map is warm for an openGauss connection even when
   * the database tree has not loaded (restored tab, filtered node, …). Runs in
   * the background (void caller) and is timeout-bounded so it never blocks or
   * hangs the connect flow. The connection-state revision guards against stale
   * refreshes overwriting a newer connection's map after a disconnect/reconnect. */
  async function refreshConnectionDatabaseModesOnce(connectionId: string, config: ConnectionConfig) {
    try {
      if (config.db_type !== "opengauss") return;
      const revision = connectionStateRevision(connectionId);
      const databases = await withMetadataLoadTimeout(connectionId, api.listDatabases(connectionId), "compatibility modes").catch(() => undefined);
      if (!databases || !isCurrentConnectionStateRevision(connectionId, revision)) return;
      const before = databaseCompatibilityModes.value;
      setDatabaseCompatibilityModesFromDatabases(connectionId, databases);
      if (databaseCompatibilityModes.value === before) return;
      // The mode map changed; invalidate completion caches for every affected
      // database. The completion cache key does not include the compatibility
      // mode, so a result cached while the mode was unknown/wrong (e.g. package
      // members surfaced as top-level routines) would otherwise be served forever.
      for (const database of databases) {
        invalidateCompletionCache(connectionId, database.name.trim());
      }
      // Refresh any expanded openGauss database subtree so PACKAGE groups appear
      // without waiting for the next manual expand.
      for (const database of databases) {
        if (!database.compatibility_mode?.trim()) continue;
        if (database.compatibility_mode.trim().toUpperCase() !== "A") continue;
        const node = findNode(treeNodes.value, `${connectionId}:${database.name.trim()}`);
        if (!node || node.type !== "database" || !node.isExpanded) continue;
        void refreshTreeNode(node).catch(() => undefined);
      }
    } catch {
      // Compatibility metadata is optional and must never create an unhandled
      // rejection in the background connection lifecycle.
    }
  }

  function refreshConnectionDatabaseModes(connectionId: string, config: ConnectionConfig): Promise<void> {
    const existing = databaseCompatibilityRefreshes.get(connectionId);
    if (existing) return existing;
    const refresh = refreshConnectionDatabaseModesOnce(connectionId, config).finally(() => {
      if (databaseCompatibilityRefreshes.get(connectionId) === refresh) databaseCompatibilityRefreshes.delete(connectionId);
    });
    databaseCompatibilityRefreshes.set(connectionId, refresh);
    return refresh;
  }

  async function ensureDatabaseCompatibilityMode(connectionId: string, database: string | undefined): Promise<string | undefined> {
    const config = getConfig(connectionId);
    if (config?.db_type !== "opengauss" || database == null) return undefined;
    const current = databaseCompatibilityMode(connectionId, database);
    if (current !== undefined) return current;
    await refreshConnectionDatabaseModes(connectionId, { ...config, id: connectionId });
    return databaseCompatibilityMode(connectionId, database);
  }

  function clearConnectionIdentifierQuote(connectionId: string) {
    clearConnectionDatabaseModes(connectionId);
    const prefix = identifierQuoteKey(connectionId);
    for (const key of identifierQuotes.value.keys()) {
      if (key.startsWith(prefix)) identifierQuotes.value.delete(key);
    }
    for (const key of identifierQuoteLoads.keys()) {
      if (key.startsWith(prefix)) identifierQuoteLoads.delete(key);
    }
  }

  function clearConnectionDatabaseModes(connectionId: string) {
    const prefix = `${connectionId}\u0000`;
    const entries = Object.entries(databaseCompatibilityModes.value).filter(([key]) => !key.startsWith(prefix));
    if (entries.length !== Object.keys(databaseCompatibilityModes.value).length) {
      databaseCompatibilityModes.value = Object.fromEntries(entries);
    }
  }

  async function refreshConnectionIdentifierQuote(connectionId: string, config: ConnectionConfig) {
    clearConnectionIdentifierQuote(connectionId);
    await ensureConnectionIdentifierQuote(connectionId, undefined, config);
  }

  function connectionErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
  }

  function isSupersededConnectionAttempt(error: unknown): boolean {
    return connectionErrorMessage(error).includes(SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE);
  }

  function isCancelledConnectionAttempt(error: unknown): boolean {
    return connectionErrorMessage(error).includes(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
  }

  function beginLocalConnectionAttempt(connectionId: string): number {
    const attempt = ++nextLocalConnectionAttempt;
    bumpConnectionStateRevision(connectionId);
    activeLocalConnectionAttempts.set(connectionId, attempt);
    connectingIds.value.add(connectionId);
    const node = findConnectionNode(connectionId);
    if (node) node.isLoading = true;
    return attempt;
  }

  function markSuccessfulLocalConnectionAttempt(connectionId: string, attempt: number) {
    successfulLocalConnectionAttempts.set(connectionId, attempt);
  }

  function forgetSuccessfulLocalConnectionAttempt(connectionId: string) {
    successfulLocalConnectionAttempts.delete(connectionId);
  }

  function bumpConnectionStateRevision(connectionId: string): number {
    const revision = (connectionStateRevisions.get(connectionId) ?? 0) + 1;
    connectionStateRevisions.set(connectionId, revision);
    // Invalidate per-node load generations under this connection (and clear sticky
    // spinners on surviving nodes). Active loaders reclaim after ensureConnected.
    treeNodeLoads.invalidateConnection(connectionId, findConnectionNode(connectionId));
    return revision;
  }

  function connectionStateRevision(connectionId: string): number {
    return connectionStateRevisions.get(connectionId) ?? 0;
  }

  function isCurrentConnectionStateRevision(connectionId: string, revision: number): boolean {
    return connectionStateRevision(connectionId) === revision;
  }

  function isCurrentLocalConnectionAttempt(connectionId: string, attempt: number): boolean {
    return activeLocalConnectionAttempts.get(connectionId) === attempt;
  }

  function isCancelledLocalConnectionAttempt(connectionId: string, attempt: number): boolean {
    return cancelledLocalConnectionAttempts.get(connectionId)?.has(attempt) === true;
  }

  function getLocalConnectionAttempt(connectionId: string): number | undefined {
    return activeLocalConnectionAttempts.get(connectionId);
  }

  function finishLocalConnectionAttempt(connectionId: string, attempt: number) {
    if (isCancelledLocalConnectionAttempt(connectionId, attempt)) {
      const attempts = cancelledLocalConnectionAttempts.get(connectionId);
      attempts?.delete(attempt);
      if (attempts?.size === 0) {
        cancelledLocalConnectionAttempts.delete(connectionId);
      }
    }
    if (!isCurrentLocalConnectionAttempt(connectionId, attempt)) return;
    activeLocalConnectionAttempts.delete(connectionId);
    connectingIds.value.delete(connectionId);
    clearConnectionNodeLoading(connectionId);
  }

  function cancelLocalConnectionAttempt(connectionId: string): boolean {
    const attempt = activeLocalConnectionAttempts.get(connectionId);
    if (attempt == null) return false;
    const attempts = cancelledLocalConnectionAttempts.get(connectionId) ?? new Set<number>();
    attempts.add(attempt);
    cancelledLocalConnectionAttempts.set(connectionId, attempts);
    activeLocalConnectionAttempts.delete(connectionId);
    connectingIds.value.delete(connectionId);
    clearConnectionNodeLoading(connectionId);
    clearConnectionRootMetadataLoad(connectionId);
    connectInFlight.delete(connectionId);
    return true;
  }

  function clearConnectionRootMetadataLoad(connectionId: string) {
    metadataLoadCoordinator.clear({
      kind: "connection-databases",
      connectionId,
      driverProfile: metadataDriverProfile(getConfig(connectionId)),
    });
  }

  function getBlockingDisconnectInFlight(connectionId: string): Promise<void> | undefined {
    const credentialClose = credentialCloseInFlight.get(connectionId);
    if (credentialClose) return credentialClose;
    return disconnectInFlightScoped.get(connectionId) ? undefined : disconnectInFlight.get(connectionId);
  }

  /** True while any disconnect for the connection is in flight (full or scoped). */
  function hasDisconnectInFlight(connectionId: string): boolean {
    return credentialCloseInFlight.has(connectionId) || disconnectInFlight.has(connectionId);
  }

  /** 用户显式关闭过、且此后没有重新连上的连接（见 `userClosedConnectionIds`）。 */
  function isConnectionClosedByUser(connectionId: string): boolean {
    return !!connectionId && userClosedConnectionIds.value.has(connectionId);
  }

  function markConnectionClosedByUser(connectionId: string): void {
    if (!connectionId || userClosedConnectionIds.value.has(connectionId)) return;
    const next = new Set(userClosedConnectionIds.value);
    next.add(connectionId);
    userClosedConnectionIds.value = next;
  }

  /**
   * 连接真的连上之后标记必须消失，否则页签界面会一直停在"连接已关闭"的空态：
   * 用户点侧栏重连、按 Run、或在对话框里补上密码后，标记不能再拦后续的被动唤醒。
   */
  function clearConnectionClosedByUser(connectionId: string): void {
    if (!connectionId || !userClosedConnectionIds.value.has(connectionId)) return;
    const next = new Set(userClosedConnectionIds.value);
    next.delete(connectionId);
    userClosedConnectionIds.value = next;
  }

  async function waitForBlockingDisconnectInFlight(connectionId: string): Promise<void> {
    const pending = getBlockingDisconnectInFlight(connectionId);
    if (pending) await pending;
  }

  function trackDisconnectRequest(connectionId: string, request: Promise<void>, scoped: boolean): Promise<void> {
    const bounded = withDisconnectRequestTimeout(connectionId, request);
    const tracked = bounded
      .catch((error) => {
        console.warn("[DBX][connection:disconnect-error]", { connectionId, error });
      })
      .finally(() => {
        if (disconnectInFlight.get(connectionId) === tracked) {
          disconnectInFlight.delete(connectionId);
          disconnectInFlightScoped.delete(connectionId);
        }
      });
    disconnectInFlight.set(connectionId, tracked);
    disconnectInFlightScoped.set(connectionId, scoped);
    return bounded;
  }

  function startDisconnectRequest(connectionId: string, metadataDrain?: Promise<void>, expectedConfigFingerprint?: string, beforeDisconnect?: () => Promise<void>): Promise<void> {
    const pendingCredentialClose = credentialCloseInFlight.get(connectionId);
    if (pendingCredentialClose) return pendingCredentialClose;
    const clientAttempt = activeLocalConnectionAttempts.get(connectionId) ?? successfulLocalConnectionAttempts.get(connectionId);
    const disconnectIfCurrent = () => {
      const config = getConfig(connectionId);
      if (expectedConfigFingerprint && (!config || connectionConfigFingerprint(config) !== expectedConfigFingerprint)) return;
      return api.disconnectDb(connectionId, clientAttempt);
    };
    if (beforeDisconnect) {
      // Register before any asynchronous retirement work. A scoped pool teardown
      // may normally overlap reconnect, but a pending forget must never do so.
      const request = Promise.resolve().then(async () => {
        let retirementFailed = false;
        let retirementError: unknown;
        try {
          await beforeDisconnect();
        } catch (error) {
          retirementFailed = true;
          retirementError = error;
        }
        try {
          const poolRequest = metadataDrain ? metadataDrain.then(disconnectIfCurrent) : Promise.resolve(disconnectIfCurrent());
          await trackDisconnectRequest(connectionId, poolRequest, clientAttempt != null);
        } catch (error) {
          if (!retirementFailed) throw error;
        }
        if (retirementFailed) throw retirementError;
      });
      const tracked = request.finally(() => {
        if (credentialCloseInFlight.get(connectionId) === tracked) credentialCloseInFlight.delete(connectionId);
      });
      // Disconnect also awaits UI persistence; observe an early rejection now.
      void tracked.catch(() => undefined);
      credentialCloseInFlight.set(connectionId, tracked);
      return tracked;
    }
    let request: Promise<void>;
    try {
      request = metadataDrain ? metadataDrain.then(disconnectIfCurrent) : Promise.resolve(disconnectIfCurrent());
    } catch (error) {
      request = Promise.reject(error);
    }
    return trackDisconnectRequest(connectionId, request, clientAttempt != null);
  }

  /**
   * One-time connections are never persisted, so the backend's "not in the saved
   * list, so reclaim it" branch in `sync_connection_configs` never fires for them
   * (see dbx-core `should_retain_runtime_config`) and `disconnect_db` is the only
   * reclaim point. Removing one must disconnect it explicitly, or its runtime
   * config, pool, and tunnel live until the process exits.
   *
   * `clientAttempt` is deliberately omitted: removal is terminal, so a superseded
   * attempt number must not skip the cleanup.
   */
  function releaseOneTimeRuntimeConnections(connectionIds: string[]) {
    for (const connectionId of connectionIds) {
      let request: Promise<void>;
      try {
        request = api.disconnectDb(connectionId);
      } catch (error) {
        request = Promise.reject(error);
      }
      void trackDisconnectRequest(connectionId, request, false).catch(() => {});
    }
  }

  /**
   * A one-time connection is deleted outright rather than left behind for a
   * reconnect, so its runtime record has nothing left to point at.
   *
   * Tab handling is deliberately NOT done here: `applyDeletedConnectionTabHandling`
   * already applied `deleteConnectionTabHandlingMode` to these connections, so
   * force-closing here would silently override the user's policy (and discard
   * unsaved SQL drafts) — exactly what that setting exists to prevent.
   */
  async function cleanupRemovedOneTimeConnections(connectionIds: string[]) {
    releaseOneTimeRuntimeConnections(connectionIds);
  }

  /**
   * 删除连接后的页签处理：按 `deleteConnectionTabHandlingMode` 决定保留哪些 SQL 页签，
   * 并在开启「记住连接名与数据库」时记录 连接名 → { 数据库名, 类型 }，供新建同名连接回填与重绑。
   *
   * `one_time` 临时连接同样走这套策略：它的页签虽然无法再执行，但里面的 SQL 文本是用户的工作，
   * 不该被静默丢弃。
   *
   * 只排除可见 schema 选择器的临时草稿连接——它们只活在弹窗交互期间，不会出现在页签里。
   * 空名连接无法按名字重绑，只跳过「记住连接名」；页签本身仍要按策略关闭/保留，
   * 否则会留下指向已删除连接的孤儿页签。
   */
  async function applyDeletedConnectionTabHandling(configs: readonly ConnectionConfig[]) {
    const targets = configs.filter((config) => !isDraftVisibleSchemasConnectionId(config.id));
    if (!targets.length) return;
    const { useQueryStore } = await import("@/stores/queryStore");
    const queryStore = useQueryStore();
    const keep = deletedConnectionTabKeepMode(settingsStore.editorSettings.deleteConnectionTabHandlingMode);
    const remember = settingsStore.editorSettings.rememberConnectionDatabaseOnDelete;
    const namedTargets = targets.filter((config) => config.name.trim() !== "");
    if (remember && namedTargets.length) settingsStore.rememberConnectionDatabases(namedTargets.map((config) => [config.name, config.database, config.db_type] as const));
    for (const config of targets) {
      queryStore.detachConnectionTabsForDelete(config.id, { keep, connectionName: remember && config.name.trim() !== "" ? config.name : undefined });
    }
    // 页签处理是同步的内存操作，但落盘是防抖的。这里立即冲刷，避免随后重启恢复出
    // 已被策略关闭的页签。
    await queryStore.flushPendingPersist().catch(() => undefined);
  }

  function cancelDisconnectKey(connectionId: string, attempt: number): string {
    return `${connectionId}:${attempt}`;
  }

  function startCancelDisconnectRequest(connectionId: string, attempt: number): Promise<void> {
    const key = cancelDisconnectKey(connectionId, attempt);
    const existing = cancelDisconnectInFlight.get(key);
    if (existing) return existing;
    let request: Promise<void>;
    try {
      request = api.disconnectDb(connectionId, attempt);
    } catch (error) {
      request = Promise.reject(error);
    }
    const tracked = withDisconnectRequestTimeout(connectionId, request)
      .catch((error) => {
        console.warn("[DBX][connection:cancel-disconnect-error]", { connectionId, attempt, error });
        throw error;
      })
      .finally(() => {
        if (cancelDisconnectInFlight.get(key) === tracked) {
          cancelDisconnectInFlight.delete(key);
        }
      });
    cancelDisconnectInFlight.set(key, tracked);
    return tracked;
  }

  async function cleanupResolvedCancelledConnectionAttempt(connectionId: string, attempt: number) {
    try {
      // A cancel request can reach the backend before connect_db registers the
      // attempt, so clean again if that cancelled connect later returns a pool.
      await withDisconnectRequestTimeout(connectionId, api.disconnectDb(connectionId, attempt));
    } catch (error) {
      console.warn("[DBX][connection:cancel-result-cleanup-error]", { connectionId, attempt, error });
    }
  }

  async function ensureLocalConnectionAttemptActiveAfterConnectResult(connectionId: string, attempt: number, cleanupConnectionId: string) {
    if (isCancelledLocalConnectionAttempt(connectionId, attempt)) {
      await cleanupResolvedCancelledConnectionAttempt(cleanupConnectionId, attempt);
      throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
    }
    ensureLocalConnectionAttemptActive(connectionId, attempt);
  }

  function ensureLocalConnectionAttemptActive(connectionId: string, attempt: number) {
    if (isCancelledLocalConnectionAttempt(connectionId, attempt)) {
      throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
    }
    if (!isCurrentLocalConnectionAttempt(connectionId, attempt)) {
      throw new Error(SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE);
    }
  }

  function setConnectionError(connectionId: string, message: string, passwordSaveError = false) {
    connectionErrors.value[connectionId] = message;
    if (passwordSaveError) connectionPasswordSaveErrors.add(connectionId);
    else connectionPasswordSaveErrors.delete(connectionId);
    connectionErrorRevisions.set(connectionId, connectionErrorRevision(connectionId) + 1);
  }

  function updateConnectionErrorPresentation(connectionId: string, expectedMessage: string, message: string) {
    // Hints decorate the current error event and must not invalidate a retry's recovery revision.
    if (connectionErrors.value[connectionId] !== expectedMessage) return;
    connectionErrors.value[connectionId] = message;
  }

  function connectionErrorRevision(connectionId?: string | null): number {
    return connectionId ? (connectionErrorRevisions.get(connectionId) ?? 0) : 0;
  }

  function clearConnectionErrorIfUnchanged(connectionId: string | null | undefined, revision: number) {
    if (!connectionId || connectionErrorRevision(connectionId) !== revision || connectionPasswordSaveErrors.has(connectionId)) return;
    clearConnectionError(connectionId);
  }

  function agentDriverUpdateHint(): string {
    return i18n.global.t("connection.agentDriverUpdateConnectionHint");
  }

  function connectionErrorWithDriverUpdateHint(config: ConnectionConfig | undefined, message: string): string {
    if (!config) return message;
    message = appendConnectionErrorHints(config, message, i18n.global.t);
    if (!hasAgentDriverUpdate(config.db_type, agentDrivers.value, config.driver_profile, { ssh: connectionUsesSsh(config) })) return message;
    return appendAgentDriverUpdateHint(message, agentDriverUpdateHint());
  }

  function refreshAgentDriversForErrorHint(): Promise<void> {
    if (agentDriversRefreshPromise) return agentDriversRefreshPromise;
    agentDriversRefreshPromise = api
      .listInstalledAgents()
      .then((drivers) => {
        agentDrivers.value = drivers;
      })
      .catch(() => undefined)
      .finally(() => {
        agentDriversRefreshPromise = null;
      });
    return agentDriversRefreshPromise;
  }

  function refreshLocalAgentDrivers(): Promise<void> {
    if (localAgentDriversRefreshPromise) return localAgentDriversRefreshPromise;
    localAgentDriversRefreshPromise = api
      .listInstalledAgentsLocal()
      .then((drivers) => {
        agentDrivers.value = drivers;
      })
      .catch(() => undefined)
      .finally(() => {
        localAgentDriversRefreshPromise = null;
      });
    return localAgentDriversRefreshPromise;
  }

  async function supportsXuguTableChildMetadata(): Promise<boolean> {
    if (!hasInstalledAgentVersion(agentDrivers.value, "xugu", XUGU_TABLE_CHILD_METADATA_AGENT_VERSION)) {
      await refreshLocalAgentDrivers();
    }
    return hasInstalledAgentVersion(agentDrivers.value, "xugu", XUGU_TABLE_CHILD_METADATA_AGENT_VERSION);
  }

  function maybeAppendAgentDriverUpdateHint(connectionId: string, baseMessage: string) {
    const config = getConfig(connectionId);
    const message = connectionErrorWithDriverUpdateHint(config, baseMessage);
    if (message !== baseMessage) {
      updateConnectionErrorPresentation(connectionId, baseMessage, message);
    }
    const expected = message !== baseMessage ? message : baseMessage;
    void refreshAgentDriversForErrorHint().then(() => {
      if (connectionErrors.value[connectionId] !== expected) return;
      const refreshedMessage = connectionErrorWithDriverUpdateHint(config, baseMessage);
      if (refreshedMessage !== expected) updateConnectionErrorPresentation(connectionId, expected, refreshedMessage);
    });
  }

  function clearConnectionError(connectionId: string) {
    connectionPasswordSaveErrors.delete(connectionId);
    if (!connectionErrors.value[connectionId]) return;
    delete connectionErrors.value[connectionId];
    connectionErrorRevisions.set(connectionId, connectionErrorRevision(connectionId) + 1);
  }

  function markConnectionHealthChecked(connectionId: string) {
    lastConnectionHealthCheckAt.value[connectionId] = Date.now();
  }

  function clearConnectionHealthCheck(connectionId: string) {
    if (!lastConnectionHealthCheckAt.value[connectionId]) return;
    delete lastConnectionHealthCheckAt.value[connectionId];
  }

  function hasRecentConnectionHealthCheck(connectionId: string) {
    const checkedAt = lastConnectionHealthCheckAt.value[connectionId];
    return typeof checkedAt === "number" && Date.now() - checkedAt < CONNECTION_HEALTH_CHECK_TTL_MS;
  }

  /**
   * Forgets warm-up bookkeeping for a connection. The backend pool is gone once a
   * connection is torn down, so a remembered timestamp must not make
   * `warmConnection` skip a warm-up that the next execution would then pay for.
   */
  function clearConnectionPrewarmState(connectionId: string) {
    const prefix = `${connectionId}\u0000`;
    for (const key of Object.keys(lastConnectionPrewarmAt.value)) {
      if (key.startsWith(prefix)) delete lastConnectionPrewarmAt.value[key];
    }
    for (const key of connectionPrewarmInFlight.keys()) {
      if (key.startsWith(prefix)) connectionPrewarmInFlight.delete(key);
    }
  }

  function connectionPrewarmKey(connectionId: string, target: { database?: string; catalog?: string; clientSessionId?: string }) {
    return [connectionId, target.database ?? "", target.catalog ?? "", target.clientSessionId ?? ""].join("\u0000");
  }

  /**
   * Warm the driver and connection pool for a connection a tab is about to use.
   *
   * Opening a SQL editor tab used to do nothing until the user pressed Run, so
   * the first execution paid pool creation, tunnel setup, and — for externally
   * driven databases such as Oracle — JDBC driver/agent startup. Those seconds
   * were visible in the loading indicator but are outside the statement timer,
   * which is why the summary could read "23ms" after a multi-second wait.
   * Warming in the background moves that cost off the critical path. Failures
   * are ignored here because the real request reports them with full context.
   */
  function warmConnection(connectionId: string, target: { database?: string; catalog?: string; clientSessionId?: string } = {}) {
    if (!connectionId || !connectedIds.value.has(connectionId)) return;
    const key = connectionPrewarmKey(connectionId, target);
    const warmedAt = lastConnectionPrewarmAt.value[key];
    if (typeof warmedAt === "number" && Date.now() - warmedAt < CONNECTION_PREWARM_TTL_MS) return;
    if (connectionPrewarmInFlight.has(key)) return;
    const promise = api
      .prewarmConnection(connectionId, target.database, target.catalog, target.clientSessionId)
      .then(() => {
        lastConnectionPrewarmAt.value[key] = Date.now();
      })
      .catch(() => {
        // A failed warm-up is not a user-facing error: the next real request
        // rebuilds the pool and surfaces any genuine failure itself.
      })
      .finally(() => {
        connectionPrewarmInFlight.delete(key);
      });
    connectionPrewarmInFlight.set(key, promise);
    void promise;
  }

  function clearConnectionNodeLoading(connectionId: string) {
    const node = findConnectionNode(connectionId);
    if (node) node.isLoading = false;
  }

  function metadataLoadTimeoutMs(config?: ConnectionConfig): number {
    return metadataLoadBudgetMs(config?.query_timeout_secs);
  }

  async function checkConnectionHealthWithTimeout(connectionId: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        api.checkConnectionHealth(connectionId),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Connection health check timed out after ${Math.ceil(CONNECTION_HEALTH_CHECK_TIMEOUT_MS / 1000)}s.`));
          }, CONNECTION_HEALTH_CHECK_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function withMetadataLoadTimeout<T>(connectionId: string, promise: Promise<T>, label: string): Promise<T> {
    const timeoutMs = metadataLoadTimeoutMs(getConfig(connectionId));
    const errorRevision = connectionErrorRevision(connectionId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Connection timed out while loading ${label} after ${Math.ceil(timeoutMs / 1000)}s. Please check the network or VPN and try again.`));
          }, timeoutMs);
        }),
      ]);
      clearConnectionErrorIfUnchanged(connectionId, errorRevision);
      return result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function withDisconnectRequestTimeout(connectionId: string, promise: Promise<void>): Promise<void> {
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void promise.catch((error) => {
      if (timedOut) console.warn("[DBX][connection:disconnect-late-error]", { connectionId, error });
    });
    try {
      await Promise.race([
        promise,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            console.warn("[DBX][connection:disconnect-timeout]", { connectionId, timeoutMs: DISCONNECT_REQUEST_TIMEOUT_MS });
            resolve();
          }, DISCONNECT_REQUEST_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function recordConnectionError(connectionId: string, error: unknown): string {
    const message = connectionErrorMessage(error);
    if (isCancelledConnectionAttempt(message)) {
      clearConnectionError(connectionId);
      return "";
    }
    setConnectionError(connectionId, message);
    maybeAppendAgentDriverUpdateHint(connectionId, message);
    return message;
  }

  /** 自动重连退避中？（只用于非用户显式触发的重连，见 ensureConnected） */
  function automaticReconnectCooldownRemainingMs(connectionId: string): number {
    return Math.max(0, (automaticReconnectBlockedUntil.get(connectionId) ?? 0) - Date.now());
  }

  function clearAutomaticReconnectCooldown(connectionId: string) {
    automaticReconnectBlockedUntil.delete(connectionId);
    automaticReconnectBlockedError.delete(connectionId);
    automaticReconnectFailureCount.delete(connectionId);
  }

  function noteAutomaticReconnectFailure(connectionId: string, error: unknown) {
    const failures = (automaticReconnectFailureCount.get(connectionId) ?? 0) + 1;
    automaticReconnectFailureCount.set(connectionId, failures);
    automaticReconnectBlockedError.set(connectionId, error);
    if (failures > AUTOMATIC_RECONNECT_BACKOFF_MS.length) {
      // 连续多次失败：停止自动重连，等用户显式重试（避免第三方安全客户端被无限触发）。
      automaticReconnectBlockedUntil.set(connectionId, Number.POSITIVE_INFINITY);
      return;
    }
    automaticReconnectBlockedUntil.set(connectionId, Date.now() + AUTOMATIC_RECONNECT_BACKOFF_MS[failures - 1]);
  }

  function automaticReconnectCooldownError(connectionId: string): Error {
    const lastError = automaticReconnectBlockedError.get(connectionId);
    return lastError instanceof Error ? lastError : new Error(connectionErrorMessage(lastError));
  }

  function markConnectionLost(connectionId: string, error: unknown) {
    connectedIds.value.delete(connectionId);
    clearEtcdAccessCapabilities(connectionId);
    clearSidebarStorageCaches(connectionId);
    clearPrimaryVisibleObjectNames(connectionId);
    clearConnectionIdentifierQuote(connectionId);
    clearConnectionNodeLoading(connectionId);
    clearConnectionHealthCheck(connectionId);
    if (activeConnectionId.value === connectionId) activeConnectionId.value = null;
    recordConnectionError(connectionId, error);
    // 被动断链同样是元数据生命周期边界：查询/健康检查发现连接已失效后，
    // 不得继续把旧 tableMeta 当作当前代次的 warm cache（PR #6640 blocker 3）。
    invalidateConnectionMetadataLifetime(connectionId);
  }

  function recordConnectionLostError(connectionId: string, error: unknown): boolean {
    if (shouldMarkDisconnected(error)) {
      markConnectionLost(connectionId, error);
      return true;
    }
    return false;
  }

  /**
   * 侧边栏搜索是后台投影：搜索为了读取元数据而被动重连失败时，不能把驱动的原始错误
   * （旧版 SQL Server 可能是一整段 TLS/加密提示）留在连接节点上，也不能每输入一个字就重试一次。
   * 搜索驱动的加载在这里登记，ensureConnected() 据此识别并降级这类失败。
   */
  const sidebarSearchLoadCounts = new Map<string, number>();

  function isSidebarSearchLoad(connectionId: string): boolean {
    return (sidebarSearchLoadCounts.get(connectionId) ?? 0) > 0;
  }

  async function withSidebarSearchLoad<T>(connectionId: string | null | undefined, work: () => Promise<T>): Promise<T> {
    const id = connectionId?.trim();
    if (!id) return work();
    sidebarSearchLoadCounts.set(id, (sidebarSearchLoadCounts.get(id) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const remaining = (sidebarSearchLoadCounts.get(id) ?? 1) - 1;
      if (remaining > 0) sidebarSearchLoadCounts.set(id, remaining);
      else sidebarSearchLoadCounts.delete(id);
    }
  }

  function sidebarSearchSkipMessage(error: unknown): string {
    const firstLine =
      connectionErrorMessage(error)
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? "";
    const detail = firstLine.length > 240 ? `${firstLine.slice(0, 240)}…` : firstLine;
    return i18n.global.t("sidebar.searchConnectionSkipped", { message: detail });
  }

  /**
   * 后台搜索重连失败：按被动断链处理（连接确实不可用了），但把驱动错误换成一行提示，
   * 这样节点上只留一句“搜索已跳过该连接”，用户显式连接时仍能看到完整错误。
   * markLost=false：查询阶段连接仍然存活（如权限拒绝），只留一行跳过提示，
   * 不替用户断开正在使用的连接。
   */
  function recordSidebarSearchConnectionFailure(connectionId: string, error: unknown, markLost = true) {
    if (markLost) markConnectionLost(connectionId, error);
    setConnectionError(connectionId, sidebarSearchSkipMessage(error));
  }

  // Metadata loaders keep this internal: match connection-loss errors before recording generic errors.
  function recordMetadataLoadError(connectionId: string, error: unknown, load?: TreeNodeLoadHandle) {
    if (load && !load.isCurrent()) return;
    // 搜索驱动的后台加载失败按“搜索跳过该连接”降级：搜索只是投影动作，不能把驱动原始错误
    // （旧版 SQL Server 会附带整段 TLS/加密提示）留在连接节点上。取消/被取代的尝试沿用原有清错处理。
    if (isSidebarSearchLoad(connectionId) && !isCancelledConnectionAttempt(error) && !isSupersededConnectionAttempt(error)) {
      // 元数据查询失败未必意味着连接已死：只有连接级错误（与 recordConnectionLostError 同一判定）
      // 才被动断链；权限拒绝等查询期错误保持连接，只降级为一行跳过提示。
      recordSidebarSearchConnectionFailure(connectionId, error, shouldMarkDisconnected(error));
      return;
    }
    if (recordConnectionLostError(connectionId, error)) return;
    recordConnectionError(connectionId, error);
  }

  async function runConnectionTreeMetadataLoad<T>(connectionId: string, node: TreeNode | null | undefined, work: (load: TreeNodeLoadHandle) => Promise<T>, handleError?: (error: unknown, load: TreeNodeLoadHandle) => void, connectedOnly = false): Promise<T | undefined> {
    if (!node) return;

    let load = beginTreeNodeLoad(node);
    let workStarted = false;
    try {
      if (connectedOnly) {
        if (!connectedIds.value.has(connectionId) || isConnectionClosedByUser(connectionId)) return;
      } else await ensureConnected(connectionId);
      load = reclaimTreeNodeLoad(load, node);
      workStarted = true;
      return await work(load);
    } catch (error) {
      if (handleError && !load.isCurrent()) return;
      if (handleError && workStarted && load.isCurrent() && !shouldMarkDisconnected(error) && !isCancelledConnectionAttempt(error) && !isSupersededConnectionAttempt(error)) {
        handleError(error, load);
        return;
      }
      recordMetadataLoadError(connectionId, error, load);
      throw error;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function withConnectionAttemptTimeout<T>(promise: Promise<T>, config: ConnectionConfig): Promise<T> {
    const timeoutMs = connectionAttemptTimeoutMs(config, tunnelProfileStore.profileById);
    const timeoutMessage = connectionAttemptTimeoutMessage(timeoutMs);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void promise.then(
      (connectionId) => {
        if (!timedOut) return;
        const cleanupConnectionId = typeof connectionId === "string" && connectionId ? connectionId : config.id;
        if (connectedIds.value.has(cleanupConnectionId)) return;
        void api.disconnectDb(cleanupConnectionId).catch((error) => {
          console.warn("[DBX][connection:timeout-cleanup-failed]", { connectionId: cleanupConnectionId, error });
        });
      },
      (error) => {
        if (!timedOut) return;
        const current = connectionErrors.value[config.id];
        if (!current || (current !== timeoutMessage && !current.startsWith(`${timeoutMessage}\n\n`))) return;
        recordConnectionError(config.id, connectionAttemptOriginalErrorMessage(timeoutMessage, connectionErrorMessage(error)));
      },
    );
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(timeoutMessage));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function normalizeConnection(config: ConnectionConfig): ConnectionConfig {
    config = { ...config };
    migrateSqlServerLegacyCompatibilityConfig(config);
    const connectTimeoutInherit = config.connect_timeout_inherit ?? settingsStore.editorSettings.connectTimeoutInheritConnectionIds.includes(config.id);
    const queryTimeoutInherit = config.query_timeout_inherit ?? settingsStore.editorSettings.queryTimeoutInheritConnectionIds.includes(config.id);
    // New inherit flags default false when absent so upgrading does not force existing
    // connections onto the global write/idle-disconnect/keepalive values.
    const writeTimeoutInherit = config.write_timeout_inherit ?? settingsStore.editorSettings.writeTimeoutInheritConnectionIds.includes(config.id);
    const idleDisconnectInherit = config.idle_disconnect_inherit ?? settingsStore.editorSettings.idleDisconnectInheritConnectionIds.includes(config.id);
    const keepaliveIntervalInherit = config.keepalive_interval_inherit ?? settingsStore.editorSettings.keepaliveIntervalInheritConnectionIds.includes(config.id);
    const labelMap: Record<string, string> = {
      mysql: "MySQL",
      postgres: "PostgreSQL",
      sqlite: "SQLite",
      redis: "Redis",
      etcd: "etcd",
      zookeeper: "Apache ZooKeeper",
      consul: "Consul",
      duckdb: "DuckDB",
      clickhouse: "ClickHouse",
      sqlserver: "SQL Server",
      mongodb: "MongoDB",
      oracle: "Oracle",
      "mongodb-legacy": MONGO_LEGACY_DRIVER_LABEL,
      elasticsearch: "Elasticsearch",
      easysearch: "Easysearch",
      meilisearch: "Meilisearch",
      solr: "Apache Solr",
      couchdb: "Apache CouchDB",
      qdrant: "Qdrant",
      milvus: "Milvus",
      weaviate: "Weaviate",
      chromadb: "ChromaDB",
      doris: "Doris",
      starrocks: "StarRocks",
      manticoresearch: "Manticore Search",
      redshift: "Redshift",
      dameng: "达梦 Dameng",
      gaussdb: "GaussDB",
      questdb: "QuestDB",
      kwdb: "KWDB",
      kingbase: "金仓KingbaseES",
      highgo: "瀚高 HighGo",
      uxdb: "优炫 UXDB",
      yashandb: "崖山 YashanDB",
      vastbase: "海量 Vastbase",
      goldendb: "金篆 GoldenDB",
      access: "Microsoft Access",
      h2: "H2",
      snowflake: "Snowflake",
      trino: "Trino",
      prestosql: "PrestoSQL",
      hive: "Hive",
      kyuubi: "Apache Kyuubi",
      impala: "Apache Impala",
      spark: "Apache Spark",
      db2: "DB2",
      informix: "Informix",
      phoenix: "Apache Phoenix",
      neo4j: "Neo4j",
      nebula: "NebulaGraph",
      cassandra: "Cassandra",
      bigquery: "BigQuery",
      spanner: "Cloud Spanner",
      kylin: "Kylin",
      ignite: "Apache Ignite",
      ignite3: "Apache Ignite 3",
      sundb: "科蓝 SUNDB",
      oscar: "神通 OSCAR",
      influxdb: "InfluxDB",
      victoriametrics: "VictoriaMetrics",
      salesforce: "Salesforce",
    };

    const profile = config.driver_profile || config.db_type;
    let dbType = config.db_type;
    if ((profile === "gaussdb" || profile === "opengauss") && dbType === "postgres") {
      dbType = "gaussdb" as ConnectionConfig["db_type"];
    } else if (profile === "kwdb" && dbType === "postgres") {
      dbType = "kwdb" as ConnectionConfig["db_type"];
    } else if (profile === "questdb" && dbType === "postgres") {
      dbType = "questdb" as ConnectionConfig["db_type"];
    } else if (profile === "redshift" && dbType === "postgres") {
      dbType = "redshift" as ConnectionConfig["db_type"];
    } else if (profile === "kingbase" && dbType === "postgres") {
      dbType = "kingbase" as ConnectionConfig["db_type"];
    } else if (profile === "highgo" && dbType === "postgres") {
      dbType = "highgo" as ConnectionConfig["db_type"];
    } else if (profile === "uxdb" && dbType === "postgres") {
      dbType = "uxdb" as ConnectionConfig["db_type"];
    } else if (profile === "vastbase" && dbType === "postgres") {
      dbType = "vastbase" as ConnectionConfig["db_type"];
    } else if (profile === "goldendb" && dbType === "mysql") {
      dbType = "goldendb" as ConnectionConfig["db_type"];
    }

    return {
      ...config,
      db_type: dbType,
      driver_profile: profile,
      driver_label: config.driver_label || labelMap[profile] || config.db_type,
      url_params: config.url_params || "",
      agent_java_options: Array.isArray(config.agent_java_options) ? config.agent_java_options : [],
      attached_databases: Array.isArray(config.attached_databases) ? config.attached_databases.filter((database) => database.name?.trim() && database.path?.trim()) : [],
      init_script: config.init_script?.trim() ? config.init_script : undefined,
      // A cleared field must become absent, not "". `resolve_notes_path` treats
      // blank as unset anyway, but an empty string would still be written to
      // the config file as though a path had been chosen.
      docs_notes_path: config.docs_notes_path?.trim() ? config.docs_notes_path.trim() : undefined,
      transport_layers: Array.isArray(config.transport_layers) ? config.transport_layers : [],
      show_system_schemas: config.show_system_schemas === true,
      sidebar_auto_load_all_tables: config.sidebar_auto_load_all_tables === true,
      connect_timeout_secs: connectTimeoutInherit ? settingsStore.editorSettings.globalConnectTimeoutSecs : config.connect_timeout_secs || 10,
      connect_timeout_inherit: connectTimeoutInherit,
      query_timeout_secs: queryTimeoutInherit ? settingsStore.editorSettings.globalQueryTimeoutSecs : (config.query_timeout_secs ?? DEFAULT_QUERY_TIMEOUT_SECS),
      query_timeout_inherit: queryTimeoutInherit,
      write_timeout_secs: writeTimeoutInherit ? settingsStore.editorSettings.globalWriteTimeoutSecs : normalizeWriteTimeoutSecs(config.write_timeout_secs),
      write_timeout_inherit: writeTimeoutInherit,
      idle_timeout_secs: config.idle_timeout_secs ?? 60,
      manual_transaction_timeout_secs: normalizeManualTransactionTimeoutSecs(config.manual_transaction_timeout_secs),
      // 空闲自动断开默认不启用（0），落盘时同样补默认值。
      idle_disconnect_secs: idleDisconnectInherit ? settingsStore.editorSettings.globalIdleDisconnectSecs : normalizeIdleDisconnectSecs(config.idle_disconnect_secs),
      idle_disconnect_inherit: idleDisconnectInherit,
      keepalive_interval_secs: keepaliveIntervalInherit ? settingsStore.editorSettings.globalKeepaliveIntervalSecs : normalizeKeepaliveIntervalSecs(config.keepalive_interval_secs),
      keepalive_interval_inherit: keepaliveIntervalInherit,
      redis_database_aliases: normalizeRedisDatabaseAliases(config.redis_database_aliases),
      redis_key_filter: dbType === "redis" && typeof config.redis_key_filter === "string" ? config.redis_key_filter.trim() || undefined : undefined,
      redis_key_templates: (() => {
        const templates = normalizeRedisKeyTemplates(config.redis_key_templates);
        return templates.length > 0 ? templates : undefined;
      })(),
      database_info: normalizeDatabaseConnectionInfo(config.database_info),
    };
  }

  function loadPinnedTreeNodeOrderFromLocalStorage(): string[] {
    try {
      if (typeof localStorage === "undefined") return [];
      const saved = localStorage.getItem(PINNED_TREE_NODES_STORAGE_KEY);
      const ids = saved ? JSON.parse(saved) : [];
      return normalizePinnedTreeNodeOrder(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
    } catch {
      return [];
    }
  }

  async function loadPinnedTreeNodeOrder(): Promise<string[]> {
    if (!isDesktop) return loadPinnedTreeNodeOrderFromLocalStorage();
    const ids = await api.loadPinnedTreeNodeIds().catch(() => []);
    const valid = normalizePinnedTreeNodeOrder(ids.filter((id): id is string => typeof id === "string"));
    if (valid.length > 0) return valid;

    // Migrate legacy localStorage values for existing desktop users.
    const legacy = loadPinnedTreeNodeOrderFromLocalStorage();
    if (legacy.length > 0) {
      await api.savePinnedTreeNodeIds(legacy).catch(() => undefined);
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(PINNED_TREE_NODES_STORAGE_KEY);
      }
    }
    return legacy;
  }

  function setPinnedTreeNodeOrder(order: readonly string[]) {
    const normalized = normalizePinnedTreeNodeOrder(order);
    pinnedTreeNodeOrder.value = normalized;
    pinnedTreeNodeIds.value = new Set(normalized);
  }

  function persistPinnedTreeNodeIds() {
    const snapshot = [...pinnedTreeNodeOrder.value];
    if (isDesktop) {
      // A later drag must never be persisted before an earlier request finishes:
      // otherwise a slow old request can overwrite the final ordering on disk.
      pinnedTreeNodePersistQueue = pinnedTreeNodePersistQueue.catch(() => undefined).then(() => api.savePinnedTreeNodeIds(snapshot).catch(() => undefined));
      return;
    }
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(PINNED_TREE_NODES_STORAGE_KEY, JSON.stringify(snapshot));
  }

  function findLoadedTreeNodeById(nodes: readonly TreeNode[], id: string): TreeNode | null {
    for (const node of nodes) {
      if (node.id === id) return node;
      const child = node.children ? findLoadedTreeNodeById(node.children, id) : null;
      if (child) return child;
      const hiddenChild = node.hiddenChildren ? findLoadedTreeNodeById(node.hiddenChildren, id) : null;
      if (hiddenChild) return hiddenChild;
    }
    return null;
  }

  function isTreeNodePinned(node: TreeNode | string): boolean {
    if (typeof node !== "string") return isPinnedKeyPresent(node, pinnedTreeNodeIds.value);
    if (pinnedTreeNodeIds.value.has(node)) return true;
    const loadedNode = findLoadedTreeNodeById(treeNodes.value, node);
    return !!loadedNode && isPinnedKeyPresent(loadedNode, pinnedTreeNodeIds.value);
  }

  const pinnedSidebarObjects = computed(() =>
    pinnedTreeNodeOrder.value.flatMap((key) => {
      const identity = parseTreeNodePinKey(key);
      const legacyNode = identity ? null : findLoadedTreeNodeById(treeNodes.value, key);
      const entry = identity ?? (legacyNode ? treeNodePinIdentity(legacyNode) : null);
      return entry?.database && (entry.type === "database" || entry.type === "table") ? [{ key, entry }] : [];
    }),
  );

  function isFixedPriorityTreeNode(node: TreeNode): boolean {
    if (node.type === "schema") {
      return !!node.connectionId && !!node.schema && isDefaultSchema(node.connectionId, node.schema);
    }
    if (node.type !== "database" && node.type !== "redis-db" && node.type !== "mongo-db") return false;
    if (!settingsStore.editorSettings.sidebarPinDefaultDatabase) return false;
    return !!node.connectionId && typeof node.database === "string" && isDefaultDatabase(node.connectionId, node.database);
  }

  function orderByPinnedTreeNodes<T>(items: readonly T[], matches: (item: T, identity: PinnedTreeNodeIdentity) => boolean): T[] {
    return orderItemsByPinnedTreeNodeOrder(items, pinnedTreeNodeOrder.value, matches, treeNodes.value);
  }

  function syncPinnedTreeState(nodes: TreeNode[]) {
    syncPinnedTreeNodeStateInPlace(nodes, pinnedTreeNodeIds.value, pinnedTreeNodeOrder.value, isFixedPriorityTreeNode);
  }

  watch(
    () => settingsStore.editorSettings.sidebarPinDefaultDatabase,
    () => {
      syncPinnedTreeState(treeNodes.value);
    },
    { flush: "post" },
  );

  function isConnectionUtilityNode(node: TreeNode): boolean {
    // dameng-users / dameng-roles must be here too: they are synthesized admin
    // nodes (fixed ids, rebuilt on every re-normalization). If they were treated
    // as metadata children, withConnectionUtilityNodes would keep the old copies
    // AND append fresh ones on every useCachedChildren pass, duplicating the
    // 用户/角色 menus once per refresh cycle.
    return (
      node.type === "oracle-db-links" ||
      node.type === "oracle-shared-objects" ||
      node.type === "user-admin" ||
      node.type === "xugu-user-admin" ||
      node.type === "dameng-users" ||
      node.type === "dameng-roles" ||
      node.type === "dameng-job-admin" ||
      node.type === "database-job-admin" ||
      node.type === "connection-extensions" ||
      node.type === "process-list" ||
      node.type === "server-dashboard" ||
      node.type === "group-tablespaces" ||
      node.type === "saved-sql-root"
    );
  }

  function connectionMetadataChildren(children: TreeNode[] | undefined): TreeNode[] {
    return (children || []).filter((child) => !isConnectionUtilityNode(child));
  }

  function hasConnectionMetadataChildren(children: TreeNode[] | undefined): boolean {
    return connectionMetadataChildren(stripTableVGroupsFromChildren(children || [])).length > 0;
  }

  // `trustEmptyMetadataChildren` distinguishes two very different reasons this
  // reload's metadata children can come back empty: the backend's raw fetch
  // returned nothing at all (still ambiguous/possibly transient — keep the
  // stale-preserve protection below), vs. the raw fetch had data but our own
  // visible-databases/visible-schemas filter deterministically reduced it to
  // zero (e.g. the only visible database was just dropped) — that emptiness
  // is legitimate and must not be overridden by stale cached children.
  function preserveExistingConnectionMetadataChildren(parent: TreeNode, children: TreeNode[], trustEmptyMetadataChildren = false): TreeNode[] {
    if (parent.type !== "connection" || hasConnectionMetadataChildren(children)) return children;
    if (trustEmptyMetadataChildren) return children;

    const existingMetadataChildren = connectionMetadataChildren(parent.children);
    const nextUtilityChildren = children.filter(isConnectionUtilityNode);
    if (existingMetadataChildren.length === 0) return children;

    return [...existingMetadataChildren, ...nextUtilityChildren];
  }

  // Leaf tree nodes (table columns / indexes / foreign keys / triggers) are
  // immutable data payloads: they never expand, never load children, and their
  // fields are never mutated after creation. A large schema can produce tens of
  // thousands of them, and Vue's deep reactivity wraps every node AND its nested
  // `meta` object in a Proxy — the dominant memory cost of the schema tree.
  // Marking each leaf raw keeps Vue from wrapping it (and, since Vue does not
  // recurse into raw objects, its `meta` too), mirroring the markRaw() treatment
  // queryStore already applies to result rows. Containers stay reactive so their
  // children / isExpanded / isLoading mutations still drive the UI.
  const LEAF_TREE_NODE_TYPES = new Set<TreeNode["type"]>(["column", "index", "fkey", "trigger", "event", "type-member"]);

  function markRawLeafTreeNodes(nodes: TreeNode[]): TreeNode[] {
    for (const node of nodes) {
      if (LEAF_TREE_NODE_TYPES.has(node.type)) {
        markRaw(node);
      } else if (node.children && node.children.length > 0) {
        markRawLeafTreeNodes(node.children);
      }
    }
    return nodes;
  }

  function clearDescendantLoadedChildrenMarkers(parentId: string) {
    const descendantPrefix = `${parentId}:`;
    for (const id of loadedTreeNodeChildrenIds.value) {
      if (id.startsWith(descendantPrefix)) loadedTreeNodeChildrenIds.value.delete(id);
    }
    for (const id of confirmedEmptyTreeNodeIds.value) {
      if (id.startsWith(descendantPrefix)) confirmedEmptyTreeNodeIds.value.delete(id);
    }
  }

  // Forget both the filtered marker and its captured pre-search children, so a
  // later restore cannot resurrect a stale projection or an outdated list.
  function forgetFilteredObjectGroupChildren(nodeId: string) {
    filteredObjectGroupChildrenIds.delete(nodeId);
    filteredObjectGroupChildrenSnapshots.delete(nodeId);
  }

  /** Drop loaded/confirmed-empty markers, metadata caches, and generations for a discarded shell. */
  function forgetTreeNodeLoadState(nodeId: string, options?: { deletePersisted?: boolean }) {
    forgetFilteredObjectGroupChildren(nodeId);
    clearLoadedChildrenCache(nodeId, options);
    treeNodeLoads.invalidatePrefix(nodeId);
  }

  function syncConfirmedEmptyTreeNodeId(parent: TreeNode) {
    if (parent.type !== "database" && parent.type !== "schema" && parent.type !== "linked-server-schema") return;
    const childCount = parent.children?.filter((child) => child.type !== "saved-sql-root").length ?? 0;
    if (childCount === 0) confirmedEmptyTreeNodeIds.value.add(parent.id);
    else confirmedEmptyTreeNodeIds.value.delete(parent.id);
  }

  function sameConnectionMetadataChildIds(existing: TreeNode[] | undefined, next: TreeNode[]): boolean {
    const previousIds = new Set(connectionMetadataChildren(existing).map((child) => child.id));
    const nextIds = new Set(connectionMetadataChildren(next).map((child) => child.id));
    if (previousIds.size !== nextIds.size) return false;
    for (const id of previousIds) {
      if (!nextIds.has(id)) return false;
    }
    return true;
  }

  function directChildIdWasRemoved(existing: TreeNode[] | undefined, next: TreeNode[]): boolean {
    const nextIds = new Set(next.map((child) => child.id));
    for (const child of existing ?? []) {
      // Pagination placeholders are replaced on every page fetch, not structural removals.
      if (child.type === "load-more") continue;
      if (!nextIds.has(child.id)) return true;
    }
    return false;
  }

  function shouldClearDescendantLoadedMarkers(parent: TreeNode, nextChildren: TreeNode[]): boolean {
    if (parent.type === "connection") {
      return !sameConnectionMetadataChildIds(parent.children, nextChildren);
    }
    if (parent.type === "database" || parent.type === "schema" || parent.type === "linked-server-schema" || objectTypesForGroupNode(parent.type)) {
      return directChildIdWasRemoved(parent.children, nextChildren);
    }
    return false;
  }

  function dedupeTreeNodeChildrenById(children: TreeNode[]): TreeNode[] {
    // Keep the LAST occurrence of each id (reverse pass): if a stale copy was
    // preserved ahead of a freshly synthesized node with the same id, the fresh
    // node — carrying the current members/data — is the one that must survive.
    const seen = new Set<string>();
    const deduped: TreeNode[] = [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      deduped.push(child);
    }
    deduped.reverse();
    return deduped;
  }

  /**
   * `reprojectingPagedList`: the child set changed only because a paged list
   * showed or hid children; none was created, dropped or replaced, so load
   * markers and metadata caches stay valid (forgetting them would also invalidate
   * metadata once per child).
   */
  function setChildren(parent: TreeNode, children: TreeNode[], options?: { trustEmptyConnectionChildren?: boolean; reprojectingPagedList?: boolean }) {
    // Merge real database siblings before reapplying folders, preserving loaded subtrees.
    if (isDatabaseVGroupContainer(parent)) {
      if (parent.children) parent.children = stripTableVGroupsFromChildren(parent.children);
      children = stripTableVGroupsFromChildren(children);
    }
    // Compare markers against the resolved child list (after connection preserve), not the raw loader payload.
    children = preserveExistingConnectionMetadataChildren(parent, children, options?.trustEmptyConnectionChildren === true);
    if (parent.type === "schema") {
      const navigation = schemaOracleNavigationNodes(parent);
      for (const group of navigation) {
        if (!children.some((child) => child.id === group.id)) {
          children = [...children, parent.children?.find((child) => child.id === group.id) ?? group];
        }
      }
    }
    if (parent.type === "database" && parent.connectionId) {
      const config = getConfig(parent.connectionId);
      if (effectiveDatabaseTypeForConnection(config) === "oceanbase-oracle") {
        const shared = oracleSharedObjects(parent, "oceanbase-oracle");
        if (!children.some((child) => child.id === shared.id)) children = [parent.children?.find((child) => child.id === shared.id) ?? shared, ...children];
      }
    }
    children = decorateDatabaseSavedSqlTreeNodes(children, savedSqlFilesByDatabase, parent.children);
    if (supportsDatabaseSavedSqlTree(parent.type)) {
      children = withDatabaseSavedSqlRoot(parent, children, savedSqlFilesByDatabase);
    }
    if (parent.type === "schema" && parent.connectionId && parent.schema && getConfig(parent.connectionId)?.db_type === "postgres") {
      const functionsIndex = children.findIndex((child) => child.type === "group-functions");
      if (functionsIndex >= 0 && !children.some((child) => child.type === "postgres-aggregate-functions")) {
        children = [...children];
        children.splice(functionsIndex + 1, 0, {
          id: `${parent.id}:__postgres_aggregate_functions`,
          type: "postgres-aggregate-functions",
          label: "tree.aggregateFunctions",
          connectionId: parent.connectionId,
          database: parent.database,
          schema: parent.schema,
          isExpanded: false,
        });
      }
    }
    // Defensive: sibling ids must be unique (RecycleScroller keys rows by id).
    // The Dameng users/roles admin nodes were once re-appended by every
    // re-normalization, leaving duplicate rows in the sidebar; last-wins keeps
    // the freshly synthesized copy so such a regression can never surface as
    // repeated menus or stale member data.
    children = dedupeTreeNodeChildrenById(children);
    if (!options?.reprojectingPagedList && shouldClearDescendantLoadedMarkers(parent, children)) {
      clearDescendantLoadedChildrenMarkers(parent.id);
    }
    if (parent.children && parent.children.length > 0) {
      const hasActiveLoad = (node: TreeNode): boolean => !!node.isLoading || !!node.children?.some(hasActiveLoad);
      const oldMap = new Map(parent.children.map((c) => [c.id, c] as const));
      const nextIds = new Set(children.map((child) => child.id));
      // Discarded shells collect here so their persisted-cache deletes can be
      // aggregated into one prefix request per ancestor (issue #9779).
      const discardedIds: string[] = [];
      // Every discarded shell invalidates metadata; one search-revision bump for
      // the batch keeps synchronous search watchers from re-walking the tree per
      // shell, which made refreshing a long database list quadratic.
      sidebarObjectSearchRevisionBatchDepth += 1;
      try {
        for (const [oldId, old] of oldMap) {
          // Removed children keep no loaded markers; also bump generations so in-flight
          // loads cannot apply if the same id is recreated later.
          if (!nextIds.has(oldId) && old.type !== "load-more" && !options?.reprojectingPagedList) {
            forgetTreeNodeLoadState(oldId, { deletePersisted: false });
            discardedIds.push(oldId);
          }
        }
        children = children.map((child) => {
          const old = oldMap.get(child.id);
          // Virtual group containers are rebuilt from the layout on every projection;
          // stale copies must never override the freshly computed arrangement.
          if (child.type === "table-vgroup") return child;
          if (old && hasActiveLoad(old)) {
            const isExpanded = old.isExpanded;
            const isLoading = old.isLoading;
            const oldChildren = old.children;
            const objectCount = child.objectCount ?? old.objectCount;
            Object.assign(old, child);
            old.isExpanded = isExpanded;
            old.isLoading = isLoading;
            old.children = oldChildren;
            old.objectCount = objectCount;
            return old;
          }
          if (old?.isExpanded) {
            return { ...child, isExpanded: true, children: old.children, objectCount: child.objectCount ?? old.objectCount };
          }
          // A partitioned table is rebuilt with its fresh `group-partitions`
          // child even while the collapsed table keeps loaded detail groups
          // such as columns and indexes. Preserve those loaded groups instead
          // of replacing the table with only the fresh partition placeholder.
          if (old && child.type === "table" && child.children?.some((item) => item.type === "group-partitions")) {
            const freshChildIds = new Set(child.children.map((item) => item.id));
            const preservedChildren = old.children?.filter((item) => !freshChildIds.has(item.id) && loadedTreeNodeChildrenIds.value.has(item.id));
            if (preservedChildren?.length) {
              return {
                ...child,
                children: [...child.children, ...preservedChildren],
                objectCount: child.objectCount ?? old.objectCount,
              };
            }
          }
          // Preserve loaded children on collapsed same-id placeholders whose
          // loaded marker is intentionally kept (table detail groups, tables/views,
          // object groups, extensions/event-triggers, packages). Dropping
          // `old.children` while keeping `loadedTreeNodeChildrenIds` turns a
          // collapsed loaded node into a "loaded with 0 children" shell and hides
          // its expander on the next parent re-expand (#17458).
          const isCollapsedShellType = old && (old.type === "database" || old.type === "schema" || old.type === "linked-server-schema");
          if (old && !isCollapsedShellType && loadedTreeNodeChildrenIds.value.has(old.id) && !filteredObjectGroupChildrenIds.has(old.id) && (child.children?.length ?? 0) === 0) {
            const preservedHiddenChildren = child.hiddenChildren ?? old.hiddenChildren;
            return {
              ...child,
              children: old.children ?? [],
              ...(preservedHiddenChildren !== undefined ? { hiddenChildren: preservedHiddenChildren } : {}),
              objectCount: child.objectCount ?? old.objectCount,
            };
          }
          if (old && objectTypesForGroupNode(old.type)) {
            return { ...child, objectCount: child.objectCount ?? old.objectCount };
          }
          // Same-id collapsed database/schema shell replace (e.g. DDL → force loadDatabases):
          // prior confirmed-empty markers belong to the discarded instance and must not skip
          // the next expand reload. Do not do this for tables/groups — load-more and list
          // refresh must preserve nested loaded markers (columns, etc.).
          if (old && !options?.reprojectingPagedList && isCollapsedShellType) {
            forgetTreeNodeLoadState(child.id, { deletePersisted: false });
            discardedIds.push(child.id);
          }
          return child;
        });
      } finally {
        sidebarObjectSearchRevisionBatchDepth -= 1;
        if (sidebarObjectSearchRevisionBatchDepth === 0 && sidebarObjectSearchRevisionBumpPending) {
          sidebarObjectSearchRevisionBumpPending = false;
          sidebarObjectSearchRevision.value += 1;
        }
      }
      deletePersistedTreeCachesForDiscardedDescendants(parent.id, discardedIds);
    }
    const migratedPins = migrateLegacyPinnedTreeNodeOrder(children, pinnedTreeNodeOrder.value);
    if (migratedPins.changed) {
      setPinnedTreeNodeOrder(migratedPins.order);
      persistPinnedTreeNodeIds();
    }
    syncPinnedTreeState(children);
    const shouldApplyVGroups = isTableVGroupContainerNode(parent) && !children.some((child) => child.type === "group-tables" || isTreeGroupNodeType(child.type));
    if (shouldApplyVGroups) {
      const vgroupResolved = resolveTableVGroupScope(parent);
      if (vgroupResolved) {
        children = applyTableVGroupsToChildren(children, tableVGroupLayouts.value[vgroupResolved.scopeKey], vgroupResolved.scope);
      }
    } else if (children.some((child) => child.type === "group-tables" || isTreeGroupNodeType(child.type))) {
      children = stripTableVGroupsFromChildren(children);
    }
    if (isDatabaseVGroupContainer(parent) && parent.connectionId) {
      const scope: TableVGroupScope = { connectionId: parent.connectionId, catalog: parent.type === "doris-catalog" ? parent.catalog : undefined, objectType: "databases" };
      children = applyTableVGroupsToChildren(children, tableVGroupLayouts.value[tableVGroupScopeKey(scope)!], scope);
    }
    parent.children = markRawLeafTreeNodes(children);
    loadedTreeNodeChildrenIds.value.add(parent.id);
    reprojectNavigationPresentation(parent, false);
    syncConfirmedEmptyTreeNodeId(parent);
  }

  function setLoadedTableMetadataChildren(parent: TreeNode, children: TreeNode[]) {
    setTableDetailChildren(parent, children);
    parent.objectCount = parent.children!.length;
  }

  function setTableDetailChildren(parent: TreeNode, children: TreeNode[]) {
    if (findSidebarSearchDetailNode(parent) === parent) {
      if (parent.children?.length) {
        const oldMap = new Map(parent.children.map((child) => [child.id, child] as const));
        children = children.map((child) => {
          const old = oldMap.get(child.id);
          if (!old) return child;
          if (old.isLoading) {
            const isExpanded = old.isExpanded;
            const isLoading = old.isLoading;
            const oldChildren = old.children;
            const objectCount = child.objectCount ?? old.objectCount;
            Object.assign(old, child);
            old.isExpanded = isExpanded;
            old.isLoading = isLoading;
            old.children = oldChildren;
            old.objectCount = objectCount;
            return old;
          }
          if (old.isExpanded) {
            return { ...child, isExpanded: true, children: old.children, objectCount: child.objectCount ?? old.objectCount };
          }
          if (isTableDetailGroupNode(old) && ((old.children?.length ?? 0) > 0 || old.objectCount !== undefined) && (child.children?.length ?? 0) === 0) {
            return { ...child, children: old.children ?? [], objectCount: child.objectCount ?? old.objectCount };
          }
          return child;
        });
      }
      parent.children = markRawLeafTreeNodes(children);
    } else {
      setChildren(parent, children);
    }
  }

  function removePinnedTreeNodes(nodes: readonly TreeNode[], canonicalize: PinnedTreeNodeIdentityCanonicalizer = (identity) => identity, legacyKeys: readonly string[] = []): boolean {
    const nextPinnedOrder = removePinnedTreeNodesFromOrder(pinnedTreeNodeOrder.value, nodes, canonicalize, legacyKeys);
    if (nextPinnedOrder.length === pinnedTreeNodeOrder.value.length && nextPinnedOrder.every((key, index) => key === pinnedTreeNodeOrder.value[index])) return false;
    setPinnedTreeNodeOrder(nextPinnedOrder);
    syncPinnedTreeState(treeNodes.value);
    persistPinnedTreeNodeIds();
    return true;
  }

  function replacePinnedTreeNode(oldNode: TreeNode, newNode: TreeNode, canonicalize: PinnedTreeNodeIdentityCanonicalizer = (identity) => identity, legacyKeys: readonly string[] = []): boolean {
    // Use the freshly loaded sidebar node when available so the persisted key
    // carries its real id, not the id of the pre-rename object.
    const loadedReplacement = findTreeNodes(treeNodes.value, (node) => pinnedTreeNodeIdentityMatches(treeNodePinIdentity(node), treeNodePinIdentity(newNode), canonicalize))[0];
    // A caller may provide a virtual row while the sidebar object is unloaded;
    // persisting that row id would create a pin that the sidebar cannot restore.
    const nextPinnedOrder = loadedReplacement ? replacePinnedTreeNodeInOrder(pinnedTreeNodeOrder.value, oldNode, loadedReplacement, canonicalize, legacyKeys) : removePinnedTreeNodesFromOrder(pinnedTreeNodeOrder.value, [oldNode], canonicalize, legacyKeys);
    if (nextPinnedOrder.length === pinnedTreeNodeOrder.value.length && nextPinnedOrder.every((key, index) => key === pinnedTreeNodeOrder.value[index])) return false;
    setPinnedTreeNodeOrder(nextPinnedOrder);
    syncPinnedTreeState(treeNodes.value);
    persistPinnedTreeNodeIds();
    return true;
  }

  function removeTreeNode(nodeId: string) {
    const node = findNode(treeNodes.value, nodeId);
    if (node) removePinnedTreeNodes([node]);

    const parent = findParentNode(treeNodes.value, nodeId);
    if (parent?.children) {
      parent.children = parent.children.filter((c) => c.id !== nodeId);
      // Keep the group badge in sync with remaining real children (exclude load-more).
      if (parent.objectCount != null) {
        parent.objectCount = withoutLoadMoreNodes(parent.children).length;
      }
    }
    if (parent?.hiddenChildren) {
      parent.hiddenChildren = parent.hiddenChildren.filter((child) => child.id !== nodeId);
    }
    if (selectedTreeNodeId.value === nodeId) selectedTreeNodeId.value = null;
    selectedTreeNodeIds.value = selectedTreeNodeIds.value.filter((id) => id !== nodeId);
    if (treeSelectionAnchorId.value === nodeId) treeSelectionAnchorId.value = null;
  }

  function buildXuguTablespacesNode(connectionId: string, existingConnectionNode?: TreeNode): TreeNode | undefined {
    const config = getConfig(connectionId);
    if (effectiveDatabaseTypeForConnection(config) !== "xugu") return undefined;
    const existing = existingConnectionNode?.children?.find((child) => child.type === "group-tablespaces");
    return {
      id: `${connectionId}:__xugu_tablespaces`,
      label: "tree.xuguTablespaces",
      type: "group-tablespaces",
      connectionId,
      // SYS_TABLESPACES/SYS_DATAFILES are scoped to the current database. The
      // optional value lets the agent switch to the configured database while
      // retaining compatibility with connections that have no default DB.
      database: config?.database || "",
      objectCount: existing?.objectCount,
      isExpanded: existing?.isExpanded ?? false,
      children: existing?.children ?? [],
    };
  }

  function buildUserAdminNode(connectionId: string, existingConnectionNode?: TreeNode): TreeNode | undefined {
    const config = getConfig(connectionId);
    if (!connectionSupportsDatabaseUserAdmin(config)) return undefined;
    const existing = existingConnectionNode?.children?.find((child) => child.type === "user-admin");
    return {
      id: `${connectionId}:__user_admin`,
      label: "tree.userAdmin",
      type: "user-admin",
      connectionId,
      database: "",
      isExpanded: existing?.isExpanded ?? false,
    };
  }

  function buildXuguUserAdminNode(connectionId: string, existingConnectionNode?: TreeNode): TreeNode | undefined {
    const config = getConfig(connectionId);
    if (effectiveDatabaseTypeForConnection(config) !== "xugu") return undefined;
    const existing = existingConnectionNode?.children?.find((child) => child.type === "xugu-user-admin");
    return {
      id: `${connectionId}:__xugu_user_admin`,
      label: "tree.xuguUserPermissions",
      type: "xugu-user-admin",
      connectionId,
      database: config?.database || "",
      isExpanded: existing?.isExpanded ?? false,
    };
  }

  function buildDamengUserNode(connectionId: string, existingConnectionNode?: TreeNode): TreeNode | undefined {
    const config = getConfig(connectionId);
    if (effectiveDatabaseTypeForConnection(config) !== "dameng") return undefined;
    const existing = existingConnectionNode?.children?.find((child) => child.type === "dameng-users");
    return {
      id: `${connectionId}:__dameng_users`,
      label: "tree.damengUsers",
      type: "dameng-users",
      connectionId,
      database: "",
      isExpanded: existing?.isExpanded ?? false,
    };
  }

  function buildDamengRoleNode(connectionId: string, existingConnectionNode?: TreeNode): TreeNode | undefined {
    const config = getConfig(connectionId);
    if (effectiveDatabaseTypeForConnection(config) !== "dameng") return undefined;
    const existing = existingConnectionNode?.children?.find((child) => child.type === "dameng-roles");
    return {
      id: `${connectionId}:__dameng_roles`,
      label: "tree.damengRoles",
      type: "dameng-roles",
      connectionId,
      database: "",
      isExpanded: existing?.isExpanded ?? false,
    };
  }

  function buildDamengJobAdminNode(connectionId: string, existingConnectionNode?: TreeNode): TreeNode | undefined {
    const config = getConfig(connectionId);
    if (nativeJobAdminEngine(config) !== "dameng") return undefined;
    const existing = existingConnectionNode?.children?.find((child) => child.type === "dameng-job-admin");
    return {
      id: `${connectionId}:__dameng_jobs`,
      label: "tree.damengJobAdmin",
      type: "dameng-job-admin",
      connectionId,
      database: "",
      isExpanded: existing?.isExpanded ?? false,
    };
  }

  function buildDatabaseJobAdminNode(connectionId: string): TreeNode | undefined {
    const config = getConfig(connectionId);
    const engine = nativeJobAdminEngine(config);
    if (!engine || engine === "dameng") return;
    return { id: `${connectionId}:__native_jobs`, label: "tree.nativeJobs", type: "database-job-admin", connectionId, database: "", isExpanded: false };
  }

  async function readOracleDatabaseLinks(
    connectionId: string,
    database: string,
    scope?: OracleDatabaseLinkScope,
    connectedOnly = false,
  ): Promise<{ links: ReturnType<typeof oracleDatabaseLinksFromResult>; truncated: boolean } | { error: unknown; status: NonNullable<TreeNode["oracleNavigationStatus"]> }> {
    const databaseType = effectiveDatabaseTypeForConnection(getConfig(connectionId));
    if (!supportsOracleDatabaseLinks(databaseType)) return { links: [], truncated: false };
    if (connectedOnly) {
      if (!connectedIds.value.has(connectionId) || isConnectionClosedByUser(connectionId)) throw new Error("Connection is closed");
    } else await ensureConnected(connectionId);
    let sessionUser: string | undefined;
    if (databaseType === "oracle" && scope?.kind === "schema") {
      const identity = await api.executeQuery(connectionId, database, "SELECT SYS_CONTEXT('USERENV', 'SESSION_USER') AS DBX_SESSION_USER FROM SYS.DUAL", undefined, undefined, { maxRows: 1, timeoutSecs: 15 });
      const value = identity.rows[0]?.[0];
      if (typeof value !== "string" || !value) throw new Error("database_link_session_identity_unavailable");
      sessionUser = value;
    }
    const sql = oracleDatabaseLinksSql(databaseType, scope, sessionUser);
    let result;
    try {
      result = await api.executeQuery(connectionId, database, sql, undefined, undefined, { maxRows: 10000, timeoutSecs: 15 });
    } catch (error) {
      const vendorCode = normalizeBackendError(error)?.diagnostics?.vendorCode;
      const code = vendorCode == null ? Number(/\bORA-(\d{5})\b/.exec(formatError(error))?.[1]) : Number(vendorCode);
      const denied = code === 1031 || (code === 942 && databaseType === "oracle" && sql.includes("FROM SYS.DBA_DB_LINKS L"));
      return { error, status: { kind: denied ? ("denied" as const) : ("error" as const), reason: formatError(error) } };
    }
    const links = oracleDatabaseLinksFromResult(result);
    if (databaseType === "oceanbase-oracle") {
      try {
        const privileges = await api.executeQuery(connectionId, database, "SELECT PRIVILEGE FROM USER_SYS_PRIVS WHERE PRIVILEGE = 'DROP DATABASE LINK'", undefined, undefined, { maxRows: 1, timeoutSecs: 15 });
        if (privileges.rows.some((row) => row[0] === "DROP DATABASE LINK")) {
          for (const link of links) {
            link.canDrop = true;
            link.permissionUnknown = false;
          }
        }
      } catch {
        // Missing or unreadable direct grants cannot rule out an enabled role.
        // Keep the unknown state; the database remains the execution authority.
      }
    }
    return { links, truncated: result.truncated === true || result.has_more === true };
  }

  async function listOracleDatabaseLinks(connectionId: string, database: string, scope?: OracleDatabaseLinkScope) {
    const result = await readOracleDatabaseLinks(connectionId, database, scope);
    if ("error" in result) throw result.error;
    return result.links;
  }

  function matchingNavigationGroups(matches: (node: TreeNode) => boolean): TreeNode[] {
    const roots: TreeNode[] = [];
    const visited = new Set<TreeNode>();
    const visit = (nodes: TreeNode[]) => {
      for (const node of nodes) {
        if (visited.has(node)) continue;
        visited.add(node);
        if (matches(node)) roots.push(node);
        if (node.children) visit(node.children);
        if (node.hiddenChildren) visit(node.hiddenChildren);
      }
    };
    visit(treeNodes.value);
    return roots;
  }

  async function refreshOracleDatabaseLinks(connectionId: string, database?: string, scope?: OracleDatabaseLinkScope) {
    const roots = matchingNavigationGroups((node) => {
      if (node.connectionId !== connectionId || node.type !== "oracle-db-links" || (database !== undefined && node.database !== database)) return false;
      const target = node.databaseLinkScope;
      if (!scope) return true;
      return scope.kind === target?.kind && (scope.kind !== "schema" || (target.kind === "schema" && scope.schema === target.schema));
    });
    await Promise.all(roots.map((root) => loadOracleDatabaseLinks(root, { force: true })));
  }

  async function refreshNativeJobTree(connectionId: string, database: string, page: NonNullable<TreeNode["nativeJobPage"]>) {
    const groups = matchingNavigationGroups((node) => node.connectionId === connectionId && node.database === database && node.type === "native-job-group" && node.nativeJobPage?.schema === page.schema && node.nativeJobPage.kind === page.kind);
    await Promise.all(groups.filter((node) => !page.schedulerCategory || node.nativeJobPage?.schedulerCategory === page.schedulerCategory).map((node) => loadNativeJobGroup(node, { force: true, background: true })));
  }

  async function loadOracleDatabaseLinks(node: TreeNode, options?: LoadTreeOptions) {
    if (!node.connectionId) return;
    await runConnectionTreeMetadataLoad(
      node.connectionId,
      node,
      async (load) => {
        if (useCachedChildren(node, options, load)) return;
        const loadingTarget = treeNodeLoadTarget(load);
        if (loadingTarget) {
          loadingTarget.oracleNavigationStatus = undefined;
          loadingTarget.objectCount = undefined;
        }
        const result = await readOracleDatabaseLinks(node.connectionId!, node.database || "", node.databaseLinkScope, true);
        if ("error" in result) {
          if (shouldMarkDisconnected(result.error) || isCancelledConnectionAttempt(result.error) || isSupersededConnectionAttempt(result.error)) throw result.error;
          setOracleNavigationFailure(load, result.status, options?.background);
          return;
        }
        const { links, truncated } = result;
        const target = treeNodeLoadTarget(load);
        if (!target) return;
        setChildren(
          target,
          links.map((link) => ({
            id: `${node.id}:${encodeURIComponent(link.owner)}:${encodeURIComponent(link.name)}`,
            label: link.name,
            type: "oracle-db-link" as const,
            connectionId: node.connectionId,
            database: node.database,
            schema: link.owner,
            databaseLinkScope: node.databaseLinkScope,
            objectName: link.name,
            comment: `${link.owner} · ${link.username} · ${link.host}`,
            isExpanded: false,
          })),
        );
        target.objectCount = truncated ? undefined : links.length;
        target.oracleNavigationStatus = truncated ? { kind: "truncated", reason: i18n.global.t("tree.navigationStatus.truncated") } : undefined;
        if (!options?.background) target.isExpanded = true;
      },
      (error, load) => {
        setOracleNavigationFailure(load, { kind: "error", reason: formatError(error) }, options?.background);
      },
      options?.connectedOnly,
    );
  }

  function setOracleNavigationFailure(load: TreeNodeLoadHandle, status: NonNullable<TreeNode["oracleNavigationStatus"]>, background = false, preserveChildren = false) {
    const target = treeNodeLoadTarget(load);
    if (!target) return;
    if (!preserveChildren) setChildren(target, []);
    loadedTreeNodeChildrenIds.value.delete(target.id);
    confirmedEmptyTreeNodeIds.value.delete(target.id);
    target.objectCount = undefined;
    target.oracleNavigationStatus = status;
    if (!background) target.isExpanded = true;
  }

  async function loadNativeJobGroup(node: TreeNode, options?: LoadTreeOptions) {
    if (!node.connectionId || !node.nativeJobPage) return;
    const { connectionId, nativeJobPage: page } = node;
    const database = node.database ?? "";
    if (options?.force && !node.isExpanded && options.background) {
      forgetTreeNodeLoadState(node.id);
      node.children = [];
      node.hiddenChildren = undefined;
      node.objectCount = undefined;
      node.oracleNavigationStatus = undefined;
      return;
    }
    await runConnectionTreeMetadataLoad(
      node.connectionId,
      node,
      async (load) => {
        if (useCachedChildren(node, options, load)) return;
        const loadingTarget = treeNodeLoadTarget(load);
        if (loadingTarget) {
          loadingTarget.oracleNavigationStatus = undefined;
          loadingTarget.objectCount = undefined;
          loadingTarget.children = [];
          loadingTarget.hiddenChildren = undefined;
          loadedTreeNodeChildrenIds.value.delete(loadingTarget.id);
          confirmedEmptyTreeNodeIds.value.delete(loadingTarget.id);
          if (!options?.background) loadingTarget.isExpanded = true;
        }
        const current = () => !!treeNodeLoadTarget(load);
        const context = await withMetadataLoadTimeout(connectionId, api.nativeJobOpenContext(connectionId, database), "objects");
        if (context.scope.connectionId !== connectionId || context.scope.database !== database) throw new Error("native_job_context_changed");
        const pageSize = 500;
        const children = new Map<string, TreeNode>();
        let offset = 0;
        while (current()) {
          const result = await withMetadataLoadTimeout(connectionId, api.nativeJobList({ scope: context.scope, ...page, filter: "", offset, limit: pageSize }), "objects");
          if (!current()) return;
          if (result.jobs.status !== "available" && result.jobs.status !== "truncated" && result.jobs.status !== "empty") {
            setOracleNavigationFailure(load, { kind: result.jobs.status, reason: result.jobs.reason }, options?.background, true);
            return;
          }
          const rows = result.jobs.status === "empty" ? [] : result.jobs.value;
          if (rows.some((job) => !nativeJobSummaryMatchesPage(job, context.scope, page))) throw new Error("native_job_page_scope_mismatch");
          const before = children.size;
          for (const job of rows.slice(0, pageSize)) {
            const child = nativeJobObjectNode(node, job.ref, job.name, job.comments);
            children.set(child.id, child);
          }
          const hasMore = result.jobs.status === "truncated" || rows.length > pageSize;
          const target = treeNodeLoadTarget(load);
          if (!target) return;
          setChildren(target, [...children.values()]);
          target.objectCount = hasMore ? undefined : children.size;
          target.oracleNavigationStatus = hasMore ? { kind: "unknown", reason: "" } : undefined;
          if (hasMore) loadedTreeNodeChildrenIds.value.delete(target.id);
          if (!hasMore) break;
          if (children.size === before) throw new Error("native_job_metadata_incomplete");
          offset += Math.min(rows.length, pageSize);
        }
      },
      (error, load) => {
        setOracleNavigationFailure(load, { kind: "error", reason: formatError(error) }, options?.background, true);
      },
      options?.connectedOnly,
    );
  }

  async function ensureNativeJobTreeSelection(node: TreeNode, selection: NativeJobAdminSelection) {
    const page = node.nativeJobPage;
    if (!node.connectionId || !page || !nativeJobSelectionMatchesPage(selection, page)) return;
    if (node.children?.some((child) => child.nativeJobSelection && nativeJobAdminSelectionKey(child.nativeJobSelection) === nativeJobAdminSelectionKey(selection))) return;
    await runConnectionTreeMetadataLoad(node.connectionId, node, async (load) => {
      const context = await api.nativeJobOpenContext(node.connectionId!, node.database || "");
      const target = { ...selection, scope: context.scope } as NativeJobRef;
      const details = await api.nativeJobRead(target, page);
      if (nativeJobRefKey(details.snapshot.ref) !== nativeJobRefKey(target) || details.snapshot.definition.status !== "available" || details.nativeIdentity.status !== "available" || details.consistency.status !== "available") throw new Error("native_job_identity_mismatch");
      const label = selection.kind === "scheduler" ? selection.name : selection.jobId;
      const current = treeNodeLoadTarget(load);
      if (!current) return;
      const directoryWasLoaded = isTreeNodeChildrenLoaded(current.id);
      const children = current.children || [];
      const leaf = nativeJobObjectNode(current, selection, label);
      setChildren(current, [...children.filter((child) => child.type !== "load-more" && child.id !== leaf.id), leaf, ...children.filter((child) => child.type === "load-more")]);
      if (!directoryWasLoaded) {
        loadedTreeNodeChildrenIds.value.delete(current.id);
        confirmedEmptyTreeNodeIds.value.delete(current.id);
      }
      // This exact read may be outside the first page; it does not establish a total.
      current.objectCount = undefined;
      current.isExpanded = true;
    });
  }

  function schemaOracleNavigationNodes(node: TreeNode): TreeNode[] {
    const engine = effectiveDatabaseTypeForConnection(getConfig(node.connectionId || ""));
    if (!node.schema || !supportsOracleDatabaseLinks(engine)) return [];
    const groups = oracleSchemaJobGroups(node);
    if (engine === "oracle") {
      groups.unshift(oracleDatabaseLinkGroup(node, { kind: "schema", schema: node.schema }));
    }
    return groups;
  }

  function withConnectionUtilityNodes(connectionId: string, children: TreeNode[], existingConnectionNode?: TreeNode): TreeNode[] {
    const nonUtilityChildren = connectionMetadataChildren(children);
    const xuguTablespacesNode = buildXuguTablespacesNode(connectionId, existingConnectionNode);
    const config = getConfig(connectionId);
    const jobNode = config?.show_native_jobs === false ? undefined : (buildDamengJobAdminNode(connectionId, existingConnectionNode) ?? buildDatabaseJobAdminNode(connectionId));
    const engine = effectiveDatabaseTypeForConnection(config);
    const shared = engine === "oracle" ? oracleSharedObjects({ id: connectionId, connectionId, database: config?.database || "" }, engine) : undefined;
    const existingShared = shared && existingConnectionNode?.children?.find((node) => node.id === shared.id);
    return [
      ...nonUtilityChildren,
      existingShared ?? shared,
      jobNode,
      buildUserAdminNode(connectionId, existingConnectionNode),
      buildXuguUserAdminNode(connectionId, existingConnectionNode),
      buildDamengUserNode(connectionId, existingConnectionNode),
      buildDamengRoleNode(connectionId, existingConnectionNode),
      xuguTablespacesNode,
    ].filter(Boolean) as TreeNode[];
  }

  function withSavedSqlRoot(connectionId: string, children: TreeNode[], existingConnectionNode?: TreeNode): TreeNode[] {
    return withConnectionUtilityNodes(connectionId, children, existingConnectionNode);
  }

  const savedSqlStore = useSavedSqlStore();
  let savedSqlFilesByDatabase = indexSavedSqlFilesByDatabase(savedSqlStore.allFiles);

  function refreshDatabaseSavedSqlTrees(nodes: TreeNode[] = treeNodes.value) {
    for (const node of nodes) {
      if (supportsDatabaseSavedSqlTree(node.type)) {
        node.children = withDatabaseSavedSqlRoot(node, node.children || [], savedSqlFilesByDatabase);
      }
      if (node.children) refreshDatabaseSavedSqlTrees(node.children);
    }
  }

  watch(
    () => savedSqlStore.treeVersion,
    () => {
      savedSqlFilesByDatabase = indexSavedSqlFilesByDatabase(savedSqlStore.allFiles);
      refreshDatabaseSavedSqlTrees();
    },
    { flush: "post" },
  );

  function schemaCacheKey(...parts: string[]): string {
    return parts.map((part) => encodeURIComponent(part)).join(":");
  }

  function ownerAwareMetadataCacheVersion(config: ConnectionConfig | undefined, version: string, schema?: string): string {
    if (schema && config?.db_type === "jdbc" && connectionShouldDiscoverJdbcSchemas(config)) {
      // Older caches contain unrestricted objects and children without schemas.
      // Keep catalog-only JDBC caches and recognized dialects on their old keys.
      return `${version}-jdbc-schema-v1`;
    }
    return config?.db_type === "informix" ? `${version}-informix-owner-v2` : version;
  }

  function supportedSidebarObjectTypes(config?: ConnectionConfig, database?: string): DatabaseObjectTreeKind[] {
    const dbType = effectiveDatabaseTypeForConnection(config);
    return sidebarObjectKindsForDatabase(dbType, databaseCompatibilityMode(config?.id, database));
  }

  function sidebarObjectTypesForScope(config: ConnectionConfig | undefined, database: string | undefined, schema?: string): DatabaseObjectTreeKind[] {
    if (config?.db_type === "xugu" && isXuguPublicSynonymScope(schema)) {
      return ["SYNONYM"];
    }
    if (config?.db_type === "xugu" && isXuguSchedulerJobScope(schema)) {
      return ["JOB"];
    }
    return supportedSidebarObjectTypes(config, database);
  }

  type OracleMaintainedSchemaRead = { token: string; promise: Promise<ReadonlySet<string> | undefined>; names?: ReadonlySet<string> };
  const oracleMaintainedSchemaReads = new Map<string, OracleMaintainedSchemaRead>();

  function oracleSchemaToken(connectionId: string, config: ConnectionConfig): string {
    return JSON.stringify([connectionStateRevision(connectionId), metadataGenerationFor(connectionId), connectionConfigFingerprint(config)]);
  }

  async function readOracleMaintainedSchemas(connectionId: string, database: string, force = false, systemSchemasOverride?: boolean): Promise<ReadonlySet<string> | undefined> {
    const config = getConfig(connectionId);
    if (!config || effectiveDatabaseTypeForConnection(config) !== "oracle" || (systemSchemasOverride ?? config.show_system_schemas) === true || !connectedIds.value.has(connectionId) || isConnectionClosedByUser(connectionId)) return;
    const token = oracleSchemaToken(connectionId, config);
    const cached = oracleMaintainedSchemaReads.get(connectionId);
    if (!force && cached?.token === token) return cached.promise;
    const promise = (async () => {
      try {
        const result = await withMetadataLoadTimeout(connectionId, api.executeQuery(connectionId, config.database ?? database, "SELECT USERNAME FROM ALL_USERS WHERE ORACLE_MAINTAINED = 'Y'", undefined, undefined, { maxRows: 10000 }), "schemas");
        const current = getConfig(connectionId);
        if (!connectedIds.value.has(connectionId) || !current || token !== oracleSchemaToken(connectionId, current)) return;
        if (result.has_more || result.rows.length >= 10000 || result.columns[0]?.toUpperCase() !== "USERNAME") return;
        return new Set(result.rows.flatMap((row) => (typeof row[0] === "string" ? [row[0]] : [])));
      } catch {
        // Older Oracle catalogs and restricted accounts retain the known-name fallback.
      }
    })();
    const read: OracleMaintainedSchemaRead = { token, promise };
    oracleMaintainedSchemaReads.set(connectionId, read);
    read.names = await promise;
    return promise;
  }

  function objectTreeCacheVersion(config: ConnectionConfig | undefined, database: string | undefined, schema: string | undefined, baseVersion: string): string {
    if (isNativePostgresTreeConfig(config) && (baseVersion === "objects-v9" || baseVersion === "objects-simple-v9")) baseVersion = `${baseVersion}-pg-roots-v1`;
    let scopedVersion = config?.db_type === "xugu" && isXuguPublicSynonymScope(schema) ? `${baseVersion}-public-synonyms` : config?.db_type === "xugu" && isXuguSchedulerJobScope(schema) ? `${baseVersion}-scheduler-jobs` : baseVersion;
    // openGauss and Vastbase gained A-mode package groups in the same release,
    // so a single condition keeps their cache invalidation in step.
    const packageTreeDbType = config?.db_type === "opengauss" || config?.db_type === "vastbase";
    const packageTreeMode = databaseCompatibilityMode(config?.id, database)?.trim().toUpperCase();
    if (packageTreeDbType && (packageTreeMode === "A" || packageTreeMode === "O" || packageTreeMode === "ORA" || packageTreeMode === "ORACLE")) {
      scopedVersion = `${scopedVersion}-a-packages-v1`;
    }
    if (oracleTriggerReadOptions(effectiveDatabaseTypeForConnection(config))) scopedVersion += "-oracle-trigger-exact-v1";
    return ownerAwareMetadataCacheVersion(config, scopedVersion, schema);
  }

  /**
   * The blank guard drops junk entries reported by drivers that pad their schema list. Cloud Spanner
   * is the exception: in GoogleSQL the empty string *is* the name of the user schema, so dropping it
   * hides every table that is not in a named schema. `keepBlankSchema` is therefore opt-in per
   * database type rather than a global relaxation.
   */
  function sortSidebarSchemaInfos(schemas: readonly SchemaInfo[], keepBlankSchema = false): SchemaInfo[] {
    const byName = new Map<string, SchemaInfo>();
    for (const schema of schemas) {
      const name = schema.name.trim();
      if (!name && !keepBlankSchema) continue;
      byName.set(name, { name, comment: schema.comment ?? null });
    }
    return sortXuguSchemaInfos([...byName.values()], compareSidebarNames);
  }

  function buildExtensionManagementNode(connectionId: string, database: string): TreeNode {
    return {
      id: `${connectionId}:${database}:__extensions`,
      label: "tree.extensions",
      type: "group-extensions",
      connectionId,
      database,
      isExpanded: false,
      children: [],
    };
  }

  function buildEventTriggersNode(connectionId: string, database: string): TreeNode {
    return {
      id: `${connectionId}:${database}:__event_triggers`,
      label: "tree.eventTriggers",
      type: "group-event-triggers",
      connectionId,
      database,
      isExpanded: false,
      children: [],
    };
  }

  async function loadEventTriggers(connectionId: string, database: string, options?: LoadTreeOptions & { isCurrent?: () => boolean }) {
    const node = findNode(treeNodes.value, `${connectionId}:${database}:__event_triggers`);
    if (!node) return;
    let load = beginTreeNodeLoad(node);
    try {
      if (options?.connectedOnly) {
        if (!connectedIds.value.has(connectionId) || isConnectionClosedByUser(connectionId)) return;
      } else await ensureConnected(connectionId);
      load = reclaimTreeNodeLoad(load, node);
      if (options?.isCurrent?.() === false) return;
      if (node.objectCount !== undefined && useCachedChildren(node, options, load)) return;
      const triggers = await withMetadataLoadTimeout(connectionId, api.listEventTriggers(connectionId, database), "event-triggers");
      const children: TreeNode[] = triggers.map((et) => ({
        id: `${node.id}:${et.name}`,
        label: et.name,
        type: "event-trigger" as const,
        connectionId,
        database,
        comment: et.comment ?? null,
        meta: et,
        isExpanded: false,
      }));
      if (options?.isCurrent?.() === false) return;
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setChildren(targetNode, children);
      targetNode.oracleNavigationStatus = undefined;
      targetNode.objectCount = children.length;
      if (!options?.background) targetNode.isExpanded = true;
    } catch (e) {
      if (options?.isCurrent?.() === false) return;
      const targetNode = treeNodeLoadTarget(load);
      if (targetNode) {
        targetNode.oracleNavigationStatus = directoryNavigationError(e);
        targetNode.objectCount = undefined;
      }
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  function isSchemaIndexGroup(node: TreeNode): boolean {
    return node.type === "group-database-indexes" && supportsSchemaIndexManagement(effectiveDatabaseTypeForConnection(node.connectionId ? getConfig(node.connectionId) : undefined));
  }

  function objectGroupCacheKey(node: TreeNode): string {
    const config = node.connectionId ? getConfig(node.connectionId) : undefined;
    const objectTreeProfileCacheKey = driverProfileObjectTreeProfileForConnection(config)?.cacheKey;
    // objects-v9: table nodes now carry canonical tableName metadata for
    // table-scoped plugin context; older cached nodes lack that identity.
    // Old TDengine snapshots can have already lost full visible partitions and
    // retain only a self-consistent first-page hidden group without a cursor.
    // Neither v3 nor objectCount proves completeness. Only reuse snapshots saved
    // by the reconciled page pipeline; leave other database/object keys unchanged.
    // v2: the TDengine group lists only root tables; v1 snapshots embed every child table.
    const defaultCacheVersion = config?.db_type === "tdengine" && node.type === "group-tables" ? "objects-tdengine-v2" : config?.db_type === "oracle" ? "objects-v8" : "objects-v9";
    const baseCacheVersion = objectTreeCacheVersion(config, node.database, node.schema, defaultCacheVersion);
    const cacheVersion = objectTreeProfileCacheKey ? `${baseCacheVersion}:${objectTreeProfileCacheKey}` : baseCacheVersion;
    const sourceIdentity = node.catalog !== undefined || node.linkedServer !== undefined ? JSON.stringify([node.catalog ?? null, node.linkedServer ?? null, node.linkedCatalog ?? null, node.linkedSchema ?? null]) : "";
    const sourceVersion = sourceIdentity ? `${cacheVersion}:source:${sourceIdentity}` : cacheVersion;
    return schemaCacheKey(node.connectionId || "", node.database || "", node.schema || "", node.type, isSchemaIndexGroup(node) ? `${sourceVersion}:exact-index-v1` : sourceVersion);
  }

  function tableNameFilterScopeKey(parts: { connectionId?: string | null; database?: string | null; schema?: string | null; nodeKind?: string | null; catalog?: string | null }): string {
    const config = getConfig(parts.connectionId ?? "");
    const native = usesNativeRelationalDirectory(config);
    const kind = parts.nodeKind === "simple-tables" && native ? "group-tables" : parts.nodeKind;
    const schema = native ? connectionObjectTreeNodeSchema(config, parts.database ?? "", parts.schema ?? undefined) : parts.schema;
    return schemaCacheKey(parts.connectionId || "", parts.catalog || "", parts.database || "", schema || "", kind || "group-tables");
  }

  function tableNameFilterForScope(parts: { connectionId?: string | null; database?: string | null; schema?: string | null; nodeKind?: string | null; catalog?: string | null }): TableNameFilter | undefined {
    const key = tableNameFilterScopeKey(parts);
    const filter = sidebarTableNameFilters.value[key];
    const config = getConfig(parts.connectionId ?? "");
    if (filter || !key.endsWith(":group-tables") || !usesNativeRelationalDirectory(config)) return filter;
    const schemas = [parts.schema || "", ...(!isSchemaAware(effectiveDatabaseTypeForConnection(config)) ? [parts.database || ""] : [])];
    return schemas.map((schema) => sidebarTableNameFilters.value[schemaCacheKey(parts.connectionId || "", parts.catalog || "", parts.database || "", schema, "simple-tables")]).find(Boolean);
  }

  function activeTableNameFilterForScope(parts: { connectionId?: string | null; database?: string | null; schema?: string | null; nodeKind?: string | null; catalog?: string | null }): TableNameFilter | undefined {
    const filter = tableNameFilterForScope(parts);
    return tableNameFilterIsEmpty(filter) ? undefined : filter;
  }

  function effectiveTableNameFilterForNode(node: TreeNode, userFilter?: TableNameFilter): TableNameFilter | undefined {
    const config = node.connectionId ? getConfig(node.connectionId) : undefined;
    const profileFilter = driverProfileObjectTreeProfileForConnection(config)?.groupOverrides.find((group) => group.nodeType === node.type)?.tableNameFilter;
    if (!profileFilter) return userFilter;
    if (!userFilter) return profileFilter;
    return normalizeTableNameFilter({
      // Dedicated groups own their include range. User-defined include patterns
      // continue to apply to the default tables group, whose profile rule is an exclusion.
      includePatterns: profileFilter.includePatterns.length > 0 ? profileFilter.includePatterns : userFilter.includePatterns,
      excludePatterns: [...profileFilter.excludePatterns, ...userFilter.excludePatterns],
    });
  }

  function tableListSourceRevision(connectionId: string): number {
    return tableListSourceRevisions.get(connectionId) ?? 0;
  }

  function bumpTableListSourceRevision(connectionId: string): void {
    tableListSourceRevisions.set(connectionId, tableListSourceRevision(connectionId) + 1);
  }

  function tableNameFilterMetadataExtra(filter: TableNameFilter | undefined, sourceRevision?: number): MetadataScopeInput["extra"] {
    return {
      ...(sourceRevision === undefined ? {} : { tableListSourceRevision: sourceRevision }),
      ...(filter
        ? {
            tableNameFilterInclude: filter.includePatterns,
            tableNameFilterExclude: filter.excludePatterns,
          }
        : {}),
    };
  }

  function setSidebarTableNameFilter(scopeKey: string, filter: TableNameFilter) {
    const normalized = normalizeTableNameFilter(filter);
    const next = { ...sidebarTableNameFilters.value };
    if (scopeKey.endsWith(":group-tables")) {
      const [connectionId, catalog, database, schema] = scopeKey.split(":").map(decodeURIComponent);
      const config = getConfig(connectionId);
      if (usesNativeRelationalDirectory(config)) {
        for (const legacySchema of [schema, ...(!isSchemaAware(effectiveDatabaseTypeForConnection(config)) ? [database] : [])]) delete next[schemaCacheKey(connectionId, catalog, database, legacySchema, "simple-tables")];
      }
    }
    if (tableNameFilterIsEmpty(normalized)) delete next[scopeKey];
    else next[scopeKey] = normalized;
    sidebarTableNameFilters.value = next;
    saveSidebarTableNameFilters(next);
    const revision = (sidebarTableNameFilterRevisions.get(scopeKey) ?? 0) + 1;
    sidebarTableNameFilterRevisions.set(scopeKey, revision);
    return revision;
  }

  function removeSidebarTableNameFiltersForConnections(connectionIds: Iterable<string>) {
    const encodedPrefixes = [...connectionIds].map((connectionId) => `${encodeURIComponent(connectionId)}:`);
    if (encodedPrefixes.length === 0) return;
    let changed = false;
    const next = { ...sidebarTableNameFilters.value };
    for (const key of Object.keys(next)) {
      if (!encodedPrefixes.some((prefix) => key.startsWith(prefix))) continue;
      delete next[key];
      sidebarTableNameFilterRevisions.delete(key);
      changed = true;
    }
    if (!changed) return;
    sidebarTableNameFilters.value = next;
    saveSidebarTableNameFilters(next);
  }

  function tableNameFilterRevisionMatches(options?: LoadTreeOptions): boolean {
    if (!options?.tableNameFilterScopeKey) return true;
    return (sidebarTableNameFilterRevisions.get(options.tableNameFilterScopeKey) ?? 0) === options.expectedTableNameFilterRevision;
  }

  function listTablesWithOptionalTableNameFilter(connectionId: string, database: string, schema: string, filter?: string, limit?: number, offset?: number, objectTypes?: DatabaseObjectTreeKind[], catalog?: string, tableNameFilter?: TableNameFilter, pageTableRoots?: boolean) {
    // Only append the root-paging flag when the caller opts in so every other
    // caller keeps the exact argument list its backend contract already had.
    if (tableNameFilter) return pageTableRoots ? api.listTables(connectionId, database, schema, filter, limit, offset, objectTypes, catalog, tableNameFilter, undefined, true) : api.listTables(connectionId, database, schema, filter, limit, offset, objectTypes, catalog, tableNameFilter);
    if (pageTableRoots) {
      if (catalog) return api.listTables(connectionId, database, schema, filter, limit, offset, objectTypes, catalog, undefined, undefined, true);
      if (objectTypes) return api.listTables(connectionId, database, schema, filter, limit, offset, objectTypes, undefined, undefined, undefined, true);
      return api.listTables(connectionId, database, schema, filter, limit, offset, undefined, undefined, undefined, undefined, true);
    }
    if (catalog) return api.listTables(connectionId, database, schema, filter, limit, offset, objectTypes, catalog);
    if (objectTypes) return api.listTables(connectionId, database, schema, filter, limit, offset, objectTypes);
    return api.listTables(connectionId, database, schema, filter, limit, offset);
  }

  function metadataListDriverProfile(connectionId?: string): string | undefined {
    return connectionId ? metadataDriverProfile(getConfig(connectionId)) : undefined;
  }

  function triggerObjectReadOptions(connectionId: string, objectTypes?: readonly string[], catalog?: string) {
    return oracleTriggerObjectReadOptions(getConfig(connectionId), objectTypes, catalog);
  }

  function metadataListCacheScope(options: {
    kind: string;
    connectionId?: string | null;
    database?: string | null;
    schema?: string | null;
    nodeKind?: string | null;
    objectTypes?: readonly string[] | null;
    searchFilter?: string | null;
    limit?: number | null;
    offset?: number | null;
    sidebarDisplayMode?: string | null;
    extra?: MetadataScopeInput["extra"];
  }): MetadataScopeInput {
    const extra = ["object-list-page", "sidebar-object-search-page"].includes(options.kind) && options.connectionId && triggerObjectReadOptions(options.connectionId, options.objectTypes ?? undefined) ? { ...options.extra, oracleTriggerContract: 1 } : options.extra;
    return {
      kind: options.kind,
      connectionId: options.connectionId,
      database: options.database,
      schema: options.schema,
      nodeKind: options.nodeKind,
      objectTypes: options.objectTypes,
      searchFilter: options.searchFilter,
      limit: options.limit,
      offset: options.offset,
      sidebarDisplayMode: options.sidebarDisplayMode,
      driverProfile: metadataListDriverProfile(options.connectionId || undefined),
      extra:
        (extra?.exactIdentity === true || options.kind === "relational-directory-page") && options.connectionId ? { ...extra, connectionRevision: connectionStateRevision(options.connectionId), metadataGeneration: metadataGenerationFor(options.connectionId, options.database ?? undefined) } : extra,
    };
  }

  // 连接元数据代次（connection generation）：disconnect / 关闭数据库 / 后端死池
  // 重连等生命周期边界会递增代次。数据标签页记录其 tableMeta 写入时的代次
  // （QueryTab.tableMetaGeneration），代次失配视同冷缓存——即使位于 30s TTL
  // 窗口内也必须重新拉取结构，且失效前启动的 in-flight 元数据请求不得把旧
  // 结果写回 tab（issue #6623 / PR #6640 review blocker 1）。
  // 语义：连接级代次影响该连接全部数据库；数据库级代次只影响单个数据库。
  // 查询代次时取两者较新者，disconnect 只 bump 连接级、closeDatabaseConnection
  // 只 bump 数据库级，因此作用域天然隔离。
  let metadataGenerationCounter = 0;
  const metadataGenerationByConnection = reactive(new Map<string, number>());
  const metadataGenerationByDatabase = reactive(new Map<string, number>());

  function metadataGenerationFor(connectionId: string, database?: string): number {
    const connectionGeneration = metadataGenerationByConnection.get(connectionId) ?? 0;
    if (database == null) return connectionGeneration;
    return Math.max(connectionGeneration, metadataGenerationByDatabase.get(`${connectionId}\x00${database}`) ?? 0);
  }

  function bumpMetadataGeneration(connectionId: string, database?: string) {
    metadataGenerationCounter += 1;
    if (database == null) {
      metadataGenerationByConnection.set(connectionId, metadataGenerationCounter);
    } else {
      metadataGenerationByDatabase.set(`${connectionId}\x00${database}`, metadataGenerationCounter);
    }
  }

  /**
   * 连接/数据库生命周期失效：shared metadata cache + 单调代次必须同步完成，
   * 这样紧随其后的 toolbar reload 立刻看到 generation mismatch，不会把旧
   * tableMeta 当成 warm。data-tab freshness 清戳经动态 import，避免与
   * queryStore 循环依赖；generation 已变时 freshness 稍晚清除也安全。
   */
  function invalidateConnectionMetadataLifetime(connectionId: string, database?: string) {
    oracleMaintainedSchemaReads.delete(connectionId);
    invalidateMetadataCaches({ connectionId, database });
    bumpMetadataGeneration(connectionId, database);
    // 该 import 是「稍后清理 freshness」的尽力而为路径：断开连接后数据标签页的
    // tableMeta 不再算 warm cache，晚一点清也安全。因此这里必须吞掉失败，避免
    // chunk 加载失败（或测试环境已销毁）变成未处理的拒绝。
    void import("@/stores/queryStore")
      .then(({ useQueryStore }) => {
        useQueryStore().staleConnectionDataTabMetadata(connectionId, database);
      })
      .catch(() => undefined);
  }

  function invalidateMetadataCaches(match: MetadataCacheInvalidation): number {
    for (const [id, { source }] of completeRelationalDirectories) {
      if ((!match.connectionId || source.connectionId === match.connectionId) && (!match.database || source.database === match.database) && (!match.schema || source.schema === match.schema)) completeRelationalDirectories.delete(id);
    }
    const { tableName: _tableName, ...searchMatch } = match;
    const invalidatedSearchPages = metadataListPageCache.invalidate({ ...searchMatch, kind: "sidebar-object-search-page" });
    if (sidebarObjectSearchRevisionBatchDepth > 0) sidebarObjectSearchRevisionBumpPending = true;
    else sidebarObjectSearchRevision.value += 1;
    for (const config of connections.value) {
      if ((config.db_type === "tdengine" || isNativePostgresTreeConfig(config)) && (!match.connectionId || match.connectionId === config.id)) {
        if (isNativePostgresTreeConfig(config)) bumpTableListSourceRevision(config.id);
        reusableTreeCacheRevisions.set(config.id, (reusableTreeCacheRevisions.get(config.id) ?? 0) + 1);
      }
    }
    return invalidatedSearchPages + metadataListPageCache.invalidate(match) + invalidateTableMetadataCache(match) + invalidateObjectBrowserRowsCache(match);
  }

  function invalidateMetadataCachesByTreePrefix(prefix: string) {
    const [connectionId, database, schema, tableName] = prefix.split(":").map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
    if (!connectionId) return;
    invalidateMetadataCaches({
      connectionId,
      database: database || undefined,
      schema: schema || undefined,
      tableName: tableName && !tableName.startsWith("__") ? tableName : undefined,
    });
  }

  function invalidateMetadataCachesForNode(node: TreeNode, options?: { skipObjectCacheInvalidation?: boolean }) {
    if (!node.connectionId) return;
    const isObjectLeaf =
      node.type === "procedure" ||
      node.type === "function" ||
      node.type === "sequence" ||
      node.type === "synonym" ||
      node.type === "event" ||
      node.type === "job" ||
      node.type === "package" ||
      node.type === "package-body" ||
      node.type === "type" ||
      node.type === "type-body" ||
      node.type === "trigger";
    const tableName = isObjectLeaf ? node.objectName || node.label : node.tableName || (node.type === "table" || node.type === "view" || node.type === "materialized_view" || node.type === "mongo-collection" || node.type === "dynamodb-table" ? node.label : undefined);
    const match = {
      connectionId: node.connectionId,
      database: node.database || undefined,
      schema: node.schema || undefined,
      tableName,
    };
    invalidateMetadataCaches(match);
    // Connection-node refresh already awaited a strict object-cache invalidation;
    // skip the fire-and-forget duplicate so no late async deletion trails it.
    if (!options?.skipObjectCacheInvalidation) void invalidateObjectDdlCache(match);
  }

  function invalidateMetadataCache(connectionId: string, database?: string, schema?: string, tableName?: string) {
    const match = { connectionId, database, schema, tableName };
    invalidateMetadataCaches(match);
    void invalidateObjectDdlCache(match);
  }

  function syncOracleTriggerNodeState(target: { connectionId: string; database: string; catalog?: string; owner: string; name: string }, trigger: TriggerInfo) {
    const metadata = exactOracleTriggerMetadata(trigger);
    if (!metadata?.objectId || metadata.owner !== target.owner || metadata.name !== target.name) return;
    const enabled = metadata.reads.enabled?.state === "available" && typeof trigger.enabled === "boolean" ? trigger.enabled : undefined;
    const valid = metadata.reads.validity?.state === "available" && typeof trigger.valid === "boolean" ? trigger.valid : undefined;
    const visit = (nodes: TreeNode[]) => {
      for (let index = 0; index < nodes.length; index++) {
        const node = nodes[index];
        const current = exactOracleTriggerNodeMetadata(node);
        if (node.connectionId === target.connectionId && node.database === target.database && node.catalog === target.catalog && current?.owner === metadata.owner && current.name === metadata.name && current.objectId === metadata.objectId) {
          // Trigger leaves are raw; replace the leaf so both tree layouts and pins render the readback.
          nodes.splice(index, 1, markRaw({ ...node, valid, meta: { ...(node.meta as TriggerInfo), enabled, valid, oracle_metadata: JSON.parse(JSON.stringify(metadata)) } }));
        } else if (node.children) visit(node.children);
      }
    };
    visit(treeNodes.value);
  }

  async function invalidateOracleTriggerLists(target: { connectionId: string; database: string; catalog?: string; owner: string }, parents: readonly { owner: string; name: string }[]) {
    // Invalidate discovery lists, not table columns/indexes/constraints or editor drafts.
    for (const schema of new Set([target.owner, ...parents.map((parent) => parent.owner)])) {
      const match = { connectionId: target.connectionId, database: target.database, schema };
      metadataListPageCache.invalidate(match);
      invalidateObjectBrowserRowsCache(match);
    }
    const prefixes = new Set<string>();
    const visit = (nodes: TreeNode[]) => {
      for (const node of nodes) {
        if (
          node.connectionId === target.connectionId &&
          node.database === target.database &&
          node.catalog === target.catalog &&
          node.type === "group-triggers" &&
          (node.tableName ? parents.some((parent) => parent.owner === node.schema && parent.name === node.tableName) : node.schema === target.owner)
        ) {
          clearLoadedChildrenCache(node.id, { deletePersisted: false, skipMetadataInvalidation: true });
          treeNodeLoads.invalidatePrefix(node.id);
          prefixes.add(`${node.id}:`);
          prefixes.add(`${schemaCacheKey(node.id)}:`);
        }
        if (node.children) visit(node.children);
        if (node.hiddenChildren) visit(node.hiddenChildren);
      }
    };
    visit(treeNodes.value);
    const results = await Promise.allSettled([...prefixes].map((prefix) => api.deleteSchemaCachePrefix(prefix)));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  type PagedTableWindow = {
    children: TreeNode[];
    objectCount: number;
    hasMore: boolean;
    nextOffset: number;
    loadMoreParent?: TableTreeLoadMoreParent;
    /** Folded identity of the row that opened this page. */
    firstAnchor?: string;
    /** Folded identity of the page's peek row, i.e. the row the next page must open with. */
    nextAnchor?: string;
  };

  /** Structural view shared by `TableInfo` and `ObjectInfo` rows of a paged list. */
  type PagedRowIdentity = {
    name: string;
    schema?: string | null;
    parent_schema?: string | null;
    parent_name?: string | null;
    trigger?: TriggerInfo | null;
  };

  function tablePageAnchorKeyOf(row: PagedRowIdentity, fallbackSchema?: string) {
    // Partitioned tables need the parent in the key: their child tables may share a name.
    return tablePageRowAnchorKey(row.name, row.parent_schema ?? row.schema ?? fallbackSchema, row.parent_name, row.trigger);
  }

  /**
   * Anchors for one fetched page. Paged loads ask for `pageSize + 1` rows and keep only
   * `pageSize` of them, so the extra probe row is exactly the row the next page has to
   * open with. Remembering it is what makes offset paging able to notice that the
   * ordered window moved (objects created or dropped above it) instead of silently
   * skipping rows (#9400).
   */
  function tablePageAnchors(rows: readonly PagedRowIdentity[], pageSize: number, hasMore: boolean, fallbackSchema?: string) {
    const first = rows[0];
    const peek = hasMore ? rows[pageSize] : undefined;
    return {
      firstAnchor: first ? tablePageAnchorKeyOf(first, fallbackSchema) : undefined,
      nextAnchor: peek ? tablePageAnchorKeyOf(peek, fallbackSchema) : undefined,
    };
  }

  /**
   * Offset paging is not snapshot consistent: when the object set changes above the
   * window between two page loads, the same offset points at a different row, so the
   * next page would be appended with a gap (or an overlap) in it (#9400). A page that
   * does not open with the anchored row — including one that comes back empty because
   * rows above the window were dropped — re-reads the whole displayed range instead:
   * offset 0 always starts at the same row, so one request lands the tree exactly on
   * the current server state, and the widened window still reports the correct
   * `nextOffset` / `hasMore` for continuing.
   */
  async function loadTablePageCheckingAnchor<T extends PagedTableWindow>(anchor: string | undefined, offset: number, pageSize: number, fetchPage: (offset: number, pageSize: number) => Promise<T>): Promise<T> {
    const page = await fetchPage(offset, pageSize);
    if (!anchor || offset <= 0) return page;
    // An empty page at a non-zero offset is drift too: the objects above the window
    // were removed, so the offset now points past the end of the list.
    if (page.firstAnchor === anchor) return page;
    return fetchPage(0, offset + pageSize);
  }

  function buildLoadMoreNode(parent: TreeNode, offset: number, pageSize: number, anchor?: string, searchFilter?: string, objectType?: "INDEX"): TreeNode {
    return {
      id: `${parent.id}:__load_more:${objectType ? `${objectType}:` : ""}${offset}`,
      label: "tree.loadMore",
      type: "load-more",
      connectionId: parent.connectionId,
      database: parent.database,
      schema: parent.schema,
      catalog: parent.catalog,
      isLoading: false,
      loadMore: {
        parentId: parent.id,
        ...(objectType ? { objectType } : {}),
        offset,
        pageSize,
        ...(searchFilter !== undefined ? { searchFilter, searchQuery: sidebarSearchQuery.value || "" } : {}),
        ...(anchor ? { anchor } : {}),
      },
    };
  }

  /** Node types whose name a sidebar folder ("databases" scope) can hold. */
  function isDatabaseFolderMemberType(node: TreeNode): boolean {
    return node.type === "database" || node.type === "mongo-db" || node.type === "schema";
  }

  /**
   * Children that stay mounted past the page: pinned ones, the pinned default
   * database or schema, sidebar folder members, opened or loaded children, and
   * children requested by name (locate in sidebar, creation, appearing on refresh).
   */
  function keepPagedTreeNode(parent: TreeNode | null | undefined, parentId: string): (node: TreeNode) => boolean {
    const kept = new Set(requestedPagedTreeNodeIds.get(parentId) ?? []);
    for (const child of stripTableVGroupsFromChildren(parent?.children ?? [])) {
      if (child.type !== "load-more" && (child.isExpanded || isTreeNodeChildrenLoaded(child.id))) kept.add(child.id);
    }
    let folderNames: Set<string> | undefined;
    if (parent?.type === "connection" && parent.connectionId) {
      const vgroupKey = tableVGroupScopeKey({ connectionId: parent.connectionId, objectType: "databases" });
      folderNames = new Set(missingTableVGroupMemberNames(vgroupKey ? tableVGroupLayouts.value[vgroupKey] : undefined, new Set()));
    }
    return (node) => kept.has(node.id) || (!!folderNames?.size && isDatabaseFolderMemberType(node) && folderNames.has(node.database ?? "")) || isTreeNodePinned(node) || isFixedPriorityTreeNode(node);
  }

  function revealKeptAndSearchedTreeNodes(parentId: string, list: PagedTreeList, parent: TreeNode | null | undefined): PagedTreeList {
    return revealPagedTreeList(list, keepPagedTreeNode(parent, parentId), pagedTreeSearch, sidebarObjectGroupPageSize());
  }

  function requestPagedTreeNodeId(parentId: string, id: string) {
    const requested = requestedPagedTreeNodeIds.get(parentId);
    if (requested) requested.add(id);
    else requestedPagedTreeNodeIds.set(parentId, new Set([id]));
  }

  /** Keeps the first child of `parentId` matching `matches` in view, now or once the list loads. */
  function requestPagedTreeChild(parentId: string, matches: (node: TreeNode) => boolean) {
    const target = pagedTreeLists.get(parentId)?.nodes.find(matches);
    if (target) {
      requestPagedTreeNodeId(parentId, target.id);
      return;
    }
    const pending = pendingPagedTreeRequests.get(parentId);
    if (pending) pending.push(matches);
    else pendingPagedTreeRequests.set(parentId, [matches]);
  }

  function isPagedTreeLoadMore(parent: TreeNode, child: TreeNode): boolean {
    if (child.type !== "load-more") return false;
    if (child.loadMore?.pagedList) return true;
    // Database pages cached before the marker existed sit directly under the connection.
    return parent.type === "connection" && !!parent.connectionId && getConfig(parent.connectionId)?.db_type !== "redis";
  }

  /** A node showing a page restored from the persisted tree cache, whose full list is not loaded yet. */
  function showsRestoredPagedTreePage(parent: TreeNode): boolean {
    return !pagedTreeLists.has(parent.id) && !!parent.children?.some((child) => isPagedTreeLoadMore(parent, child));
  }

  function pagedTreeListChildren(parent: TreeNode, list: PagedTreeList): TreeNode[] {
    const { nodes, hasMore } = projectPagedTreeList(list);
    if (!hasMore) return nodes;
    const loadMore = buildLoadMoreNode(parent, list.shown, sidebarObjectGroupPageSize());
    return [...nodes, { ...loadMore, loadMore: { ...loadMore.loadMore!, pagedList: true } }];
  }

  /**
   * Pages a loader's full child list: returns the children to mount (the list
   * itself when it fits in one page) and keeps the rest for "load more", search
   * and navigation. A refresh keeps how far the user paged and keeps children
   * that appeared since the previous list in view.
   */
  function pageTreeChildren(parent: TreeNode, nodes: TreeNode[], continuingDirectory = false): TreeNode[] {
    const pageSize = sidebarObjectGroupPageSize();
    const previous = pagedTreeLists.get(parent.id);
    if (previous && !continuingDirectory) for (const id of newPagedTreeNodeIds(previous, nodes, pageSize)) requestPagedTreeNodeId(parent.id, id);
    const pending = pendingPagedTreeRequests.get(parent.id);
    if (pending) {
      pendingPagedTreeRequests.delete(parent.id);
      for (const matches of pending) {
        const target = nodes.find(matches);
        if (target) requestPagedTreeNodeId(parent.id, target.id);
      }
    }
    const previousShown = previous?.shown ?? parent.children?.find((child) => isPagedTreeLoadMore(parent, child))?.loadMore?.offset;
    const created = createPagedTreeList(nodes, pageSize, previousShown);
    if (!created) {
      pagedTreeLists.delete(parent.id);
      return nodes;
    }
    const list = revealKeptAndSearchedTreeNodes(parent.id, created, parent);
    pagedTreeLists.set(parent.id, list);
    return pagedTreeListChildren(parent, list);
  }

  /**
   * Re-projects a paged list into the live parent node, keeping its other
   * children in place. Never persisted: the tree cache keeps the page the loader
   * wrote, so paging deep in one session cannot slow down the next start.
   */
  function applyPagedTreeList(parentId: string, list: PagedTreeList) {
    pagedTreeLists.set(parentId, list);
    const parent = findNode(treeNodes.value, parentId);
    if (!parent) return;
    const listIds = new Set(list.nodes.map((node) => node.id));
    const isPaged = (child: TreeNode) => listIds.has(child.id) || isPagedTreeLoadMore(parent, child);
    const current = stripTableVGroupsFromChildren(parent.children ?? []);
    const firstPaged = current.findIndex(isPaged);
    const insertAt = firstPaged < 0 ? current.length : firstPaged;
    const others = current.filter((child) => !isPaged(child));
    const before = current.slice(0, insertAt).filter((child) => !isPaged(child));
    const children = [...before, ...pagedTreeListChildren(parent, list), ...others.slice(before.length)];
    setChildren(parent, parent.type === "connection" && parent.connectionId ? withSavedSqlRoot(parent.connectionId, connectionMetadataChildren(children), parent) : children, { reprojectingPagedList: true });
  }

  async function showMorePagedTreeChildren(parent: TreeNode) {
    // A page rendered from the persisted tree cache has no full list yet.
    if (!pagedTreeLists.has(parent.id)) await loadTreeNodeChildren(parent, { force: true });
    const list = pagedTreeLists.get(parent.id);
    if (!list) return;
    applyPagedTreeList(parent.id, revealKeptAndSearchedTreeNodes(parent.id, showMorePagedTreeList(list, sidebarObjectGroupPageSize()), findNode(treeNodes.value, parent.id)));
  }

  /**
   * Mounts a child the sidebar must show even when it sorts past the loaded page
   * (locate in sidebar, opening a tab on it). No-op for unpaged lists.
   */
  async function revealPagedTreeChild(parentId: string, matches: (node: TreeNode) => boolean) {
    const parent = findNode(treeNodes.value, parentId);
    if (!parent) return;
    const list = pagedTreeLists.get(parentId);
    if (list) {
      requestPagedTreeChild(parentId, matches);
      const next = revealKeptAndSearchedTreeNodes(parentId, list, parent);
      if (next !== list) applyPagedTreeList(parentId, next);
    } else if (parent.connectionId && connectedIds.value.has(parent.connectionId) && showsRestoredPagedTreePage(parent)) {
      // Loading the full list consumes the request while projecting.
      requestPagedTreeChild(parentId, matches);
      await loadTreeNodeChildren(parent, { force: true });
    }
  }

  function revealPagedDatabase(connectionId: string, database: string) {
    return revealPagedTreeChild(connectionId, (node) => isDatabaseFolderMemberType(node) && node.database === database);
  }

  /** Schemas page under their database node, or directly under the connection for schema-scoped engines (Oracle). */
  async function revealPagedSchema(connectionId: string, database: string, schema: string) {
    const matches = (node: TreeNode) => node.type === "schema" && node.schema === schema;
    const databaseNodeId = `${connectionId}:${database}`;
    if (findNode(treeNodes.value, databaseNodeId)) await revealPagedTreeChild(databaseNodeId, matches);
    await revealPagedTreeChild(connectionId, matches);
  }

  function revealPagedMongoCollection(connectionId: string, database: string, collection: string) {
    return revealPagedTreeChild(`${connectionId}:${database}`, (node) => node.type === "mongo-collection" && node.label === collection);
  }

  function revealPagedDocumentIndex(connectionId: string, index: string) {
    return revealPagedTreeChild(connectionId, (node) => node.type === "elasticsearch-index" && node.label === index);
  }

  function restoredPagedTreePages(nodes: TreeNode[], found: TreeNode[] = []): TreeNode[] {
    for (const node of nodes) {
      if (node.connectionId && connectedIds.value.has(node.connectionId) && showsRestoredPagedTreePage(node)) found.push(node);
      if (node.children?.length) restoredPagedTreePages(node.children, found);
    }
    return found;
  }

  /** Mounts hidden children matching the sidebar search; an empty query unmounts earlier hits. */
  async function revealSidebarPagedSearchMatches(query: string, options: SidebarSearchMatcherOptions) {
    const trimmed = query.trim();
    const matcher = trimmed ? createSidebarLabelMatcher(trimmed, options) : null;
    pagedTreeSearch = matcher ? (label) => matcher(label) !== null : null;
    if (pagedTreeSearch) {
      // A page restored from the persisted tree cache has no full list to search
      // yet; loading it applies the search while projecting.
      await Promise.all(restoredPagedTreePages(treeNodes.value).map((node) => loadTreeNodeChildren(node, { force: true }).catch(() => undefined)));
    }
    for (const [parentId, list] of pagedTreeLists) {
      const next = revealKeptAndSearchedTreeNodes(parentId, list, findNode(treeNodes.value, parentId));
      if (next !== list) applyPagedTreeList(parentId, next);
    }
  }

  /** Drops every paged list and request below a connection; parent ids are the connection id or start with it. */
  function forgetPagedTreeLists(connectionId: string) {
    for (const map of [pagedTreeLists, requestedPagedTreeNodeIds, pendingPagedTreeRequests] as Map<string, unknown>[]) {
      // Deleting the visited entry while iterating a Map is safe.
      for (const parentId of map.keys()) {
        if (parentId === connectionId || parentId.startsWith(`${connectionId}:`)) map.delete(parentId);
      }
    }
  }

  function withoutLoadMoreNodes(children: TreeNode[] | undefined): TreeNode[] {
    return (children || []).filter((child) => child.type !== "load-more");
  }

  function objectGroupChildrenFromObjects(options: { node: TreeNode; parentNodeId: string; effectiveSchema?: string; objectTypes: DatabaseObjectTreeKind[]; objects: ObjectInfo[] }): TreeNode[] {
    const databaseType = options.node.connectionId ? effectiveDatabaseTypeForConnection(getConfig(options.node.connectionId)) : undefined;
    const grouped = buildGroupedObjectTreeNodes({
      nodeId: options.parentNodeId,
      connectionId: options.node.connectionId || "",
      database: options.node.database || "",
      schema: options.effectiveSchema,
      catalog: options.node.catalog,
      objects: options.objects.filter((object) => options.objectTypes.includes(normalizedObjectTreeKind(object.object_type))),
      databaseType,
      groupNodeType: options.node.type,
    });
    const refreshedGroup = grouped.find((group) => group.type === options.node.type);
    const children = refreshedGroup?.children ?? [];
    return supportsPackageMemberExpansion(databaseType, databaseCompatibilityMode(options.node.connectionId, options.node.database)) ? markPackageNodesExpandable(children) : children;
  }

  function completionTableDetail(comment: string | null | undefined): string | undefined {
    const normalized = comment?.trim();
    return normalized ? `→ ${normalized}` : undefined;
  }

  function tableCommentFromDetail(detail: string | null | undefined): string | undefined {
    if (!detail) return undefined;
    const arrowIndex = detail.indexOf("→");
    if (arrowIndex >= 0) {
      const comment = detail.slice(arrowIndex + 1).trim();
      if (comment) return comment;
    }
    return undefined;
  }

  function tableInfosToCompletionTables(tables: readonly TableInfo[], schema?: string, catalog?: string): SqlCompletionTable[] {
    return tables.map((table) => {
      const comment = table.comment?.trim();
      const detail = completionTableDetail(comment);
      return {
        name: table.name,
        catalog,
        schema,
        type: sqlObjectNavigationTypeFromTableType(table.table_type),
        ...(detail ? { detail, comment } : {}),
        ...completionTableTypeMetadata(table.table_type),
      };
    });
  }

  function completionTableTypeMetadata(tableType: string | null | undefined): Partial<Pick<SqlCompletionTable, "tableType">> {
    if (tableType?.trim().toUpperCase() === "SYNONYM") return { tableType: "SYNONYM" };
    if (!tableType || !isTdengineStableTableType(tableType)) return {};
    return { tableType: tableType.trim() };
  }

  function sameSidebarObjectName(left: string | undefined, right: string | undefined): boolean {
    return (left || "").toLowerCase() === (right || "").toLowerCase();
  }

  function treeNodeObjectIdentity(node: TreeNode): string {
    const trigger = exactOracleTriggerNodeMetadata(node);
    if (trigger) return oracleTriggerIdentityKey(trigger, node.catalog);
    return `${node.type}\0${node.schema || ""}\0${node.label}`;
  }

  function mergeLocatedTreeChildren(parent: TreeNode, currentChildren: TreeNode[], pageChildren: TreeNode[], connectionId: string, database: string): TreeNode[] {
    const tableChildren = pageChildren.filter((child) => child.type === "table");
    const nonTableChildren = pageChildren.filter((child) => child.type !== "table");
    const merged = tableChildren.length ? mergeTableTreePageChildren(currentChildren, tableChildren, connectionId, database) : [...currentChildren];
    const existing = new Map(merged.map((node) => [treeNodeObjectIdentity(node), node]));
    for (const child of nonTableChildren) {
      const key = treeNodeObjectIdentity(child);
      const existingNode = existing.get(key);
      if (existingNode) {
        if (exactOracleTriggerNodeMetadata(child)) Object.assign(existingNode, child);
        if (child.type === "package" && child.xuguPackageBodyAvailable === true) {
          existingNode.xuguPackageBodyAvailable = true;
          existingNode.xuguPackageBodyValid = child.xuguPackageBodyValid;
          existingNode.valid = existingNode.valid === false || child.valid === false ? false : (existingNode.valid ?? child.valid ?? null);
        }
        continue;
      }
      merged.push(child);
      existing.set(key, child);
    }
    const config = parent.connectionId ? getConfig(parent.connectionId) : undefined;
    return sortSidebarTreeChildrenByNameKeepingTableVGroups(parent, merged, config?.db_type);
  }

  function findTreeNodes(nodes: TreeNode[], predicate: (node: TreeNode) => boolean): TreeNode[] {
    const matches: TreeNode[] = [];
    for (const node of nodes) {
      if (predicate(node)) matches.push(node);
      if (node.children) matches.push(...findTreeNodes(node.children, predicate));
      const hiddenOnlyChildren = node.hiddenChildren?.filter((child) => !(node.children || []).includes(child));
      if (hiddenOnlyChildren?.length) matches.push(...findTreeNodes(hiddenOnlyChildren, predicate));
    }
    return matches;
  }

  async function loadPagedTableGroupChildren(options: {
    node: TreeNode;
    parentNodeId: string;
    querySchema: string;
    effectiveSchema?: string;
    objectTypes: DatabaseObjectTreeKind[];
    offset: number;
    pageSize: number;
    searchFilter?: string;
    pagedSearch?: boolean;
    force?: boolean;
  }): Promise<PagedTableWindow> {
    if (!options.node.connectionId || options.node.database == null) {
      return { children: [], objectCount: 0, hasMore: false, nextOffset: options.offset };
    }
    const searchFilter = (options.searchFilter ?? sidebarSearchQuery.value) || undefined;
    const userTableNameFilter = activeTableNameFilterForScope({
      connectionId: options.node.connectionId,
      database: options.node.database,
      schema: options.node.schema,
      nodeKind: options.node.type,
      catalog: options.node.catalog,
    });
    const tableNameFilter = effectiveTableNameFilterForNode(options.node, userTableNameFilter);
    const sourceRevision = tableListSourceRevision(options.node.connectionId);
    // Table-scoped search must page through the full ordered result set, just
    // like unfiltered loads, instead of silently stopping at the first budget
    // window. Global sidebar search keeps the bounded single-shot fetch.
    const paginate = options.pagedSearch || !searchFilter || getConfig(options.node.connectionId)?.db_type === "oceanbase-oracle";
    // PostgreSQL-family backends can count only top-level relations against the
    // page size and return every partition below them, so one page fully loads
    // the partition groups it shows (issue #13860).
    const rootPaged = paginate && !searchFilter && tableNameFilterIsEmpty(tableNameFilter) && pagesTablePartitionsWithRootPage(getConfig(options.node.connectionId));
    // TDengine: list super tables and ordinary tables only; child tables load when their super table is expanded.
    const rootsOnly = paginate && !searchFilter && tableNameFilterIsEmpty(tableNameFilter) && loadsChildTablesOnDemand(getConfig(options.node.connectionId));
    const fetchLimit = paginate ? options.pageSize + 1 : SIDEBAR_TABLE_SEARCH_RESULT_BUDGET;
    const fetchOffset = paginate ? options.offset : undefined;
    const tables = await loadCachedMetadataListPage<TableInfo[]>(
      metadataListCacheScope({
        kind: "table-list-page",
        connectionId: options.node.connectionId,
        database: options.node.database,
        schema: options.querySchema,
        nodeKind: options.node.type,
        objectTypes: options.objectTypes,
        searchFilter,
        limit: fetchLimit,
        offset: fetchOffset,
        sidebarDisplayMode: "grouped",
        extra: { ...tableNameFilterMetadataExtra(tableNameFilter, sourceRevision), catalog: options.node.catalog, linkedServer: options.node.linkedServer, linkedCatalog: options.node.linkedCatalog, linkedSchema: options.node.linkedSchema },
      }),
      () => listTablesWithOptionalTableNameFilter(options.node.connectionId!, options.node.database!, options.querySchema, searchFilter, fetchLimit, fetchOffset, options.objectTypes, options.node.catalog, tableNameFilter, rootPaged || rootsOnly),
      { force: options.force },
    );
    const anchorTables = rootPaged ? tables.filter((table) => !table.parent_name) : tables;
    const hasMore = paginate ? anchorTables.length > options.pageSize : false;
    const pageTables = rootPaged ? partitionPageTables(tables, options.pageSize) : hasMore ? tables.slice(0, options.pageSize) : tables;
    if (tableListSourceRevision(options.node.connectionId) === sourceRevision) {
      indexCompletionTables(options.node.connectionId, options.node.database, options.effectiveSchema, tableInfosToCompletionTables(pageTables, options.effectiveSchema));
    }
    const objects = mergeTableInfosIntoObjects([], pageTables, options.effectiveSchema);
    const children = objectGroupChildrenFromObjects({
      node: options.node,
      parentNodeId: options.parentNodeId,
      effectiveSchema: options.effectiveSchema,
      objectTypes: options.objectTypes,
      objects,
    });
    const lastTable = pageTables[pageTables.length - 1];
    return {
      children,
      objectCount: children.length,
      hasMore,
      nextOffset: options.offset + (rootPaged ? Math.min(anchorTables.length, options.pageSize) : pageTables.length),
      loadMoreParent: rootPaged ? undefined : lastTable?.parent_name ? { schema: lastTable.parent_schema, name: lastTable.parent_name } : undefined,
      ...tablePageAnchors(anchorTables, options.pageSize, hasMore, options.effectiveSchema),
    };
  }

  async function loadPagedObjectGroupChildren(options: {
    node: TreeNode;
    parentNodeId: string;
    querySchema: string;
    effectiveSchema?: string;
    objectTypes: DatabaseObjectTreeKind[];
    offset: number;
    pageSize: number;
    searchFilter?: string;
    force?: boolean;
    simpleIndexes?: boolean;
  }): Promise<PagedTableWindow> {
    if (!options.node.connectionId || options.node.database == null) {
      return { children: [], objectCount: 0, hasMore: false, nextOffset: options.offset };
    }
    const searchFilter = options.searchFilter || undefined;
    const exactIdentity = options.simpleIndexes || isSchemaIndexGroup(options.node);
    const querySchema = exactIdentity ? (options.node.schema ?? options.node.database) : options.querySchema;
    const userTableNameFilter = activeTableNameFilterForScope({
      connectionId: options.node.connectionId,
      database: options.node.database,
      schema: options.node.schema,
      nodeKind: options.node.type,
      catalog: options.node.catalog,
    });
    const tableNameFilter = effectiveTableNameFilterForNode(options.node, userTableNameFilter);
    const readOptions = triggerObjectReadOptions(options.node.connectionId, options.objectTypes, options.node.catalog);
    const paginate = exactIdentity || !searchFilter || getConfig(options.node.connectionId)?.db_type === "oceanbase-oracle" || !!readOptions;
    const fetchLimit = paginate ? options.pageSize + 1 : undefined;
    const fetchOffset = paginate ? options.offset : undefined;
    const cacheOwner = exactIdentity ? treeNodeLoads.observe(options.node.id) : undefined;
    const objects = await loadCachedMetadataListPage<ObjectInfo[]>(
      metadataListCacheScope({
        kind: "object-list-page",
        connectionId: options.node.connectionId,
        database: options.node.database,
        schema: querySchema,
        nodeKind: options.simpleIndexes ? "simple-indexes" : options.node.type,
        objectTypes: options.objectTypes,
        searchFilter,
        limit: fetchLimit,
        offset: fetchOffset,
        extra: { ...tableNameFilterMetadataExtra(tableNameFilter), catalog: options.node.catalog, linkedServer: options.node.linkedServer, linkedCatalog: options.node.linkedCatalog, linkedSchema: options.node.linkedSchema, ...(exactIdentity ? { exactIdentity: true } : {}) },
      }),
      () =>
        exactIdentity
          ? api.listObjects(options.node.connectionId!, options.node.database!, querySchema, options.objectTypes, searchFilter, fetchLimit, fetchOffset, options.node.catalog, tableNameFilter, undefined, true)
          : readOptions
            ? api.listObjects(options.node.connectionId!, options.node.database!, querySchema, options.objectTypes, searchFilter, fetchLimit, fetchOffset, options.node.catalog, tableNameFilter, undefined, readOptions)
            : tableNameFilter || options.node.catalog
              ? api.listObjects(options.node.connectionId!, options.node.database!, options.querySchema, options.objectTypes, searchFilter, fetchLimit, fetchOffset, options.node.catalog, tableNameFilter)
              : api.listObjects(options.node.connectionId!, options.node.database!, options.querySchema, options.objectTypes, searchFilter, fetchLimit, fetchOffset),
      { force: options.force, isCurrent: cacheOwner ? () => cacheOwner.isCurrent() : undefined },
    );
    const hasMore = paginate && objects.length > options.pageSize;
    const pageObjects = hasMore ? objects.slice(0, options.pageSize) : objects;
    const children = options.simpleIndexes
      ? buildSimpleObjectTreeNodes({ nodeId: options.parentNodeId, connectionId: options.node.connectionId, database: options.node.database, schema: options.effectiveSchema, objects: pageObjects, databaseType: effectiveDatabaseTypeForConnection(getConfig(options.node.connectionId)) })
      : objectGroupChildrenFromObjects({
          node: options.node,
          parentNodeId: options.parentNodeId,
          effectiveSchema: options.effectiveSchema,
          objectTypes: options.objectTypes,
          objects: pageObjects,
        });
    return {
      children,
      objectCount: children.length,
      hasMore,
      nextOffset: options.offset + pageObjects.length,
      ...(exactIdentity
        ? {
            firstAnchor: objects[0] ? JSON.stringify([objects[0].schema, objects[0].name, objects[0].parent_schema, objects[0].parent_name]) : undefined,
            nextAnchor: hasMore ? JSON.stringify([objects[options.pageSize].schema, objects[options.pageSize].name, objects[options.pageSize].parent_schema, objects[options.pageSize].parent_name]) : undefined,
          }
        : tablePageAnchors(objects, options.pageSize, hasMore, options.effectiveSchema)),
    };
  }

  async function searchSidebarObjects(node: TreeNode, query: string, signal: AbortSignal, onProgress?: (children: TreeNode[]) => void): Promise<TreeNode[]> {
    const revision = sidebarObjectSearchRevision.value;
    const connectionId = node.connectionId;
    if (!query.trim() || !connectionId || node.database == null || !connectedIds.value.has(connectionId) || signal.aborted) return [];
    const config = getConfig(connectionId);
    const groupTypes = objectTypesForGroupNode(node.type, effectiveDatabaseTypeForConnection(config));
    const objectTypes = (groupTypes ?? sidebarObjectTypesForScope(config, node.database, node.schema)).filter((type) => type !== "TABLE" && type !== "VIEW" && type !== "MATERIALIZED_VIEW");
    if (!objectTypes.length) return [];
    const querySchema = connectionObjectTreeQuerySchema(config, node.database, node.schema);
    const effectiveSchema = connectionObjectTreeNodeSchema(config, node.database, node.schema);
    const pageSize = sidebarObjectGroupPageSize();
    const requestGroups = supportsSchemaIndexManagement(effectiveDatabaseTypeForConnection(config))
      ? [
          { objectTypes: objectTypes.filter((type) => type !== "INDEX"), schema: querySchema, exactIdentity: false },
          { objectTypes: objectTypes.filter((type) => type === "INDEX"), schema: node.schema ?? node.database, exactIdentity: true },
        ]
      : [{ objectTypes, schema: querySchema, exactIdentity: false }];
    const objects: ObjectInfo[] = [];
    const childrenFromObjects = () => {
      const children = groupTypes
        ? objectGroupChildrenFromObjects({ node, parentNodeId: objectGroupRefreshParentId(node) ?? node.id, effectiveSchema, objectTypes, objects })
        : markPackageNodesExpandable(buildSimpleObjectTreeNodes({ nodeId: node.id, connectionId, database: node.database!, schema: effectiveSchema, catalog: node.catalog, objects, databaseType: effectiveDatabaseTypeForConnection(config) }));
      return children.map((child) => ({ ...child, catalog: node.catalog, linkedServer: node.linkedServer, linkedCatalog: node.linkedCatalog, linkedSchema: node.linkedSchema }));
    };
    const publish = () => {
      if (!signal.aborted) onProgress?.(childrenFromObjects());
    };
    const completeDirectory = requestGroups.some((request) => request.exactIdentity && request.objectTypes.length > 0) ? undefined : completeRelationalDirectoryObjects(node, objectTypes);
    if (completeDirectory) {
      const normalizedQuery = query.trim().toLowerCase();
      for (const object of completeDirectory) {
        if (fuzzyTextMatch(object.name, normalizedQuery) || fuzzyTextMatch(object.comment ?? "", normalizedQuery)) objects.push(object);
      }
      const children = childrenFromObjects();
      if (!signal.aborted) onProgress?.(children);
      return children;
    }
    for (const request of requestGroups) {
      if (!request.objectTypes.length) continue;
      const readOptions = triggerObjectReadOptions(connectionId, request.objectTypes, node.catalog);
      const groupStart = objects.length;
      const pageScope = (offset: number) =>
        metadataListCacheScope({
          kind: "sidebar-object-search-page",
          connectionId,
          database: node.database!,
          schema: request.schema,
          nodeKind: node.type,
          objectTypes: request.objectTypes,
          searchFilter: query,
          limit: pageSize,
          offset,
          extra: { catalog: node.catalog ?? "", ...(request.exactIdentity ? { exactIdentity: true } : {}) },
        });
      const loadRemotePage = (offset: number, force: boolean) =>
        loadCachedMetadataListPage<ObjectInfo[]>(
          pageScope(offset),
          async () => {
            signal.throwIfAborted();
            const executionId = `sidebar-search-${uuid()}`;
            const cancel = () => {
              void api.cancelQuery(executionId).catch(() => false);
            };
            signal.addEventListener("abort", cancel, { once: true });
            try {
              const rows = request.exactIdentity
                ? await api.listObjects(connectionId, node.database!, request.schema, request.objectTypes, query, pageSize, offset, node.catalog, undefined, executionId, true)
                : readOptions
                  ? await api.listObjects(connectionId, node.database!, request.schema, request.objectTypes, query, pageSize, offset, node.catalog, undefined, executionId, readOptions)
                  : await api.listObjects(connectionId, node.database!, request.schema, request.objectTypes, query, pageSize, offset, node.catalog, undefined, executionId);
              signal.throwIfAborted();
              if (revision !== sidebarObjectSearchRevision.value) throw new DOMException("Search metadata invalidated", "AbortError");
              return rows;
            } finally {
              signal.removeEventListener("abort", cancel);
            }
          },
          { force },
        );

      let offset = 0;
      let refreshFromStart = false;

      // Publish consecutive cached pages immediately. A stale page remains useful
      // as the first paint. Any cached snapshot is then revalidated from zero so
      // a fresh-but-incomplete cache cannot hide objects added outside the app.
      while (!signal.aborted && connectedIds.value.has(connectionId)) {
        const cached = metadataListPageCache.get(pageScope(offset), { allowStale: true });
        if (!cached) break;
        refreshFromStart = true;
        objects.push(...(cached.value as ObjectInfo[]));
        publish();
        if (cached.stale || cached.value.length < pageSize) break;
        offset += cached.value.length;
      }

      if (refreshFromStart) {
        objects.splice(groupStart);
        offset = 0;
      }
      while (!signal.aborted && connectedIds.value.has(connectionId)) {
        const page = await loadRemotePage(offset, refreshFromStart);
        signal.throwIfAborted();
        objects.push(...page);
        publish();
        if (page.length < pageSize) break;
        offset += page.length;
      }
    }
    if (signal.aborted || !connectedIds.value.has(connectionId)) return [];
    return childrenFromObjects();
  }

  async function loadPagedSimpleTableChildren(options: {
    nodeId: string;
    connectionId: string;
    database: string;
    querySchema: string;
    effectiveSchema?: string;
    nonTableObjectTypes: DatabaseObjectTreeKind[];
    offset: number;
    pageSize: number;
    searchFilter?: string;
    pagedSearch?: boolean;
    force?: boolean;
  }): Promise<PagedTableWindow> {
    const searchFilter = (options.searchFilter ?? sidebarSearchQuery.value) || undefined;
    const tableNameFilter = activeTableNameFilterForScope({
      connectionId: options.connectionId,
      database: options.database,
      schema: options.effectiveSchema ?? options.querySchema,
      nodeKind: "simple-tables",
    });
    const sourceRevision = tableListSourceRevision(options.connectionId);
    const readOptions = triggerObjectReadOptions(options.connectionId, options.nonTableObjectTypes);
    if ((getConfig(options.connectionId)?.db_type === "oceanbase-oracle" || readOptions) && !tableNameFilter) {
      const objectTypes = (["TABLE", ...options.nonTableObjectTypes] as DatabaseObjectTreeKind[]).filter((type) => ["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION", "TRIGGER", "PACKAGE", "PACKAGE_BODY", "SEQUENCE", "SYNONYM"].includes(type));
      const objects = await loadCachedMetadataListPage<ObjectInfo[]>(
        metadataListCacheScope({
          kind: "object-list-page",
          connectionId: options.connectionId,
          database: options.database,
          schema: options.querySchema,
          nodeKind: "simple-objects",
          objectTypes,
          searchFilter,
          limit: options.pageSize + 1,
          offset: options.offset,
          sidebarDisplayMode: "simple",
          extra: tableNameFilterMetadataExtra(tableNameFilter, sourceRevision),
        }),
        () =>
          readOptions
            ? api.listObjects(options.connectionId, options.database, options.querySchema, objectTypes, searchFilter, options.pageSize + 1, options.offset, undefined, undefined, undefined, readOptions)
            : api.listObjects(options.connectionId, options.database, options.querySchema, objectTypes, searchFilter, options.pageSize + 1, options.offset),
        { force: options.force },
      );
      const hasMore = objects.length > options.pageSize;
      const pageObjects = objects.slice(0, options.pageSize);
      const children = markPackageNodesExpandable(buildSimpleObjectTreeNodes({ nodeId: options.nodeId, connectionId: options.connectionId, database: options.database, schema: options.effectiveSchema, objects: pageObjects, databaseType: "oceanbase-oracle" }));
      if (tableListSourceRevision(options.connectionId) === sourceRevision) {
        const tables = pageObjects.filter((object) => object.object_type === "TABLE").map((object) => ({ name: object.name, table_type: "TABLE", comment: object.comment }));
        indexCompletionTables(options.connectionId, options.database, options.effectiveSchema, tableInfosToCompletionTables(tables, options.effectiveSchema));
      }
      const anchor = (object: ObjectInfo | undefined) =>
        object ? (exactOracleTriggerMetadata(object.trigger) ? tablePageRowAnchorKey(object.name, object.schema, object.parent_name, object.trigger) : JSON.stringify([object.schema ?? options.effectiveSchema, object.name, object.object_type, object.signature ?? ""])) : undefined;
      return { children, objectCount: children.length, hasMore, nextOffset: options.offset + pageObjects.length, firstAnchor: anchor(objects[0]), nextAnchor: hasMore ? anchor(objects[options.pageSize]) : undefined };
    }
    const paginate = options.pagedSearch || !searchFilter || getConfig(options.connectionId)?.db_type === "oceanbase-oracle";
    const rootPaged = paginate && !searchFilter && tableNameFilterIsEmpty(tableNameFilter) && pagesTablePartitionsWithRootPage(getConfig(options.connectionId));
    // TDengine: list super tables and ordinary tables only; child tables load when their super table is expanded.
    const rootsOnly = paginate && !searchFilter && tableNameFilterIsEmpty(tableNameFilter) && loadsChildTablesOnDemand(getConfig(options.connectionId));
    const fetchLimit = paginate ? options.pageSize + 1 : SIDEBAR_TABLE_SEARCH_RESULT_BUDGET;
    const fetchOffset = paginate ? options.offset : undefined;
    const tables = await loadCachedMetadataListPage<TableInfo[]>(
      metadataListCacheScope({
        kind: "table-list-page",
        connectionId: options.connectionId,
        database: options.database,
        schema: options.querySchema,
        nodeKind: "simple-tables",
        searchFilter,
        limit: fetchLimit,
        offset: fetchOffset,
        sidebarDisplayMode: "simple",
        extra: tableNameFilterMetadataExtra(tableNameFilter, sourceRevision),
      }),
      () => listTablesWithOptionalTableNameFilter(options.connectionId, options.database, options.querySchema, searchFilter, fetchLimit, fetchOffset, undefined, undefined, tableNameFilter, rootPaged || rootsOnly),
      { force: options.force },
    );
    const anchorTables = rootPaged ? tables.filter((table) => !table.parent_name) : tables;
    const hasMore = paginate ? anchorTables.length > options.pageSize : false;
    const pageTables = rootPaged ? partitionPageTables(tables, options.pageSize) : hasMore ? tables.slice(0, options.pageSize) : tables;
    if (tableListSourceRevision(options.connectionId) === sourceRevision) {
      indexCompletionTables(options.connectionId, options.database, options.effectiveSchema, tableInfosToCompletionTables(pageTables, options.effectiveSchema));
    }

    const children = buildTableTreeNodes({
      nodeId: options.nodeId,
      connectionId: options.connectionId,
      database: options.database,
      schema: options.effectiveSchema,
      tables: pageTables,
    });
    const lastTable = pageTables[pageTables.length - 1];
    return {
      children,
      objectCount: children.length,
      hasMore,
      nextOffset: options.offset + (rootPaged ? Math.min(anchorTables.length, options.pageSize) : pageTables.length),
      loadMoreParent: rootPaged ? undefined : lastTable?.parent_name ? { schema: lastTable.parent_schema, name: lastTable.parent_name } : undefined,
      ...tablePageAnchors(anchorTables, options.pageSize, hasMore, options.effectiveSchema),
    };
  }

  async function loadSimpleSupplementalObjectChildren(options: {
    node: TreeNode;
    nodeId: string;
    connectionId: string;
    database: string;
    querySchema: string;
    effectiveSchema?: string;
    objectTypes: DatabaseObjectTreeKind[];
    cacheKey: string;
    loadOptions?: LoadTreeOptions;
    load: TreeNodeLoadHandle;
  }) {
    if (options.objectTypes.length === 0) return;
    const searchFilter = activeTreeLoadSearchFilter(options.loadOptions);
    const pgIsCurrent = postgresTreeScopeGuard(options.node);
    const databaseType = effectiveDatabaseTypeForConnection(getConfig(options.connectionId));
    const exactIndexes = supportsSchemaIndexManagement(databaseType) && options.objectTypes.includes("INDEX");
    const ordinaryTypes = exactIndexes ? options.objectTypes.filter((type) => type !== "INDEX") : options.objectTypes;
    const queries = [...(!searchFilter && ordinaryTypes.length ? [{ objectTypes: ordinaryTypes, exactIdentity: false }] : []), ...(exactIndexes ? [{ objectTypes: ["INDEX"] as DatabaseObjectTreeKind[], exactIdentity: true }] : [])];
    for (const query of queries) {
      try {
        if (query.exactIdentity) {
          if (!options.load.isCurrent() || isTreeLoadSearchChanged(searchFilter, options.loadOptions)) return;
          const pageSize = sidebarObjectGroupPageSize();
          const page = await loadPagedObjectGroupChildren({
            node: options.node,
            parentNodeId: options.nodeId,
            querySchema: options.querySchema,
            effectiveSchema: options.effectiveSchema,
            objectTypes: ["INDEX"],
            offset: 0,
            pageSize,
            searchFilter,
            force: options.loadOptions?.force,
            simpleIndexes: true,
          });
          if (isTreeLoadSearchChanged(searchFilter, options.loadOptions)) return;
          const targetNode = treeNodeLoadTarget(options.load);
          if (!targetNode || !pgIsCurrent()) return;
          const currentChildren = (targetNode.children || []).filter((child) => !(child.type === "index" && child.objectScope === "schema") && child.loadMore?.objectType !== "INDEX");
          const mergedChildren = mergeLocatedTreeChildren(targetNode, currentChildren, page.children, options.connectionId, options.database);
          setChildren(targetNode, page.hasMore ? [...mergedChildren, buildLoadMoreNode(targetNode, page.nextOffset, pageSize, page.nextAnchor, searchFilter || "", "INDEX")] : mergedChildren);
          targetNode.objectCount = mergedChildren.filter((child) => child.type !== "load-more").length;
          continue;
        }
        const querySchema = options.querySchema;
        const readOptions = triggerObjectReadOptions(options.connectionId, query.objectTypes, options.node.catalog);
        const objects = await loadCachedMetadataListPage<ObjectInfo[]>(
          metadataListCacheScope({
            kind: "object-list-page",
            connectionId: options.connectionId,
            database: options.database,
            schema: querySchema,
            nodeKind: "simple-supplemental",
            objectTypes: query.objectTypes,
            searchFilter,
            sidebarDisplayMode: "simple",
            extra: options.node.catalog ? { catalog: options.node.catalog } : undefined,
          }),
          () =>
            readOptions
              ? api.listObjects(options.connectionId, options.database, querySchema, query.objectTypes, undefined, undefined, undefined, options.node.catalog, undefined, undefined, readOptions)
              : options.node.catalog
                ? api.listObjects(options.connectionId, options.database, querySchema, query.objectTypes, undefined, undefined, undefined, options.node.catalog)
                : api.listObjects(options.connectionId, options.database, querySchema, query.objectTypes),
          { force: options.loadOptions?.force },
        );
        const supplementalObjects = filterSimpleSidebarSupplementalObjects(objects);
        if (supplementalObjects.length === 0) continue;
        let supplementalChildren = buildSimpleObjectTreeNodes({
          nodeId: options.nodeId,
          connectionId: options.connectionId,
          database: options.database,
          schema: options.effectiveSchema,
          catalog: options.node.catalog,
          objects: supplementalObjects,
          databaseType,
        });
        if (supportsPackageMemberExpansion(databaseType, databaseCompatibilityMode(options.connectionId, options.database))) {
          supplementalChildren = markPackageNodesExpandable(supplementalChildren);
        }
        if (supplementalChildren.length === 0) return;
        if (isTreeLoadSearchChanged(searchFilter, options.loadOptions)) return;
        const targetNode = treeNodeLoadTarget(options.load);
        if (!targetNode || !pgIsCurrent()) return;

        const loadMoreNodes = (targetNode.children || []).filter((child) => child.type === "load-more");
        const currentChildren = withoutLoadMoreNodes(targetNode.children);
        const mergedChildren = mergeLocatedTreeChildren(targetNode, currentChildren, supplementalChildren, options.connectionId, options.database);
        const nextChildren = [...mergedChildren, ...loadMoreNodes];
        setChildren(targetNode, nextChildren);
        targetNode.objectCount = mergedChildren.length;
        await savePersistedTreeChildren(options.cacheKey, nextChildren, targetNode);
      } catch (error) {
        if (query.exactIdentity && !isTreeLoadSearchChanged(searchFilter, options.loadOptions)) recordMetadataLoadError(options.connectionId, error, options.load);
        // Some drivers only expose table metadata; keep the already-rendered table tree usable.
        console.debug("[DBX][metadata:simple-supplemental:error]", {
          connectionId: options.connectionId,
          database: options.database,
          schema: options.effectiveSchema,
          error,
        });
      }
    }
  }

  function refreshStaleTreeNode(node: TreeNode) {
    const searchFilter = sidebarSearchQuery.value || "";
    if (searchFilter) return;
    const liveNode = treeNodeInSidebarTree(node);
    if (!liveNode) return;
    if (staleTreeRefreshIds.has(liveNode.id)) return;
    staleTreeRefreshIds.add(liveNode.id);
    const expandedIds = collectExpandedNodeIds([liveNode]);
    clearLoadedChildrenCache(liveNode.id);
    const refreshOptions = { force: true, expectedSidebarSearchQuery: searchFilter };
    void loadTreeNodeChildren(liveNode, refreshOptions)
      .then(() => {
        if ((sidebarSearchQuery.value || "") !== searchFilter) return;
        return restoreExpandedChildren(liveNode, expandedIds, refreshOptions);
      })
      .finally(() => staleTreeRefreshIds.delete(liveNode.id));
  }

  // The metadata tree cache must not persist UI state. isExpanded flags written
  // while a schema was expanded would replay that expansion on every cache hit
  // (a manual collapse never rewrites the cache), so opening a connection would
  // keep auto-expanding a schema the user collapsed. Expansion state is instead
  // restored from the live tree (restoreExpandedChildren) within a session.
  // Copy-on-write: collapsed subtrees are reused as-is, so persisting a long table page list
  // only clones the nodes that were actually expanded.
  function stripTreeNodeExpansionState(nodes: TreeNode[]): TreeNode[] {
    let stripped: TreeNode[] | undefined;
    nodes.forEach((node, index) => {
      const dropped = (node.type === "index" && node.objectScope === "schema") || node.loadMore?.objectType === "INDEX";
      let next: TreeNode | undefined = dropped ? undefined : node;
      if (!dropped) {
        const { oracleNavigationStatus, ...cached } = node;
        const children = oracleNavigationStatus ? [] : node.children ? stripTreeNodeExpansionState(node.children) : node.children;
        const hiddenChildren = oracleNavigationStatus ? undefined : node.hiddenChildren ? stripTreeNodeExpansionState(node.hiddenChildren) : node.hiddenChildren;
        if (oracleNavigationStatus || node.isExpanded !== false || children !== node.children || hiddenChildren !== node.hiddenChildren) {
          next = { ...cached, isExpanded: false, children, hiddenChildren, ...(oracleNavigationStatus ? { objectCount: undefined } : {}) };
        }
      }
      if (next !== node && !stripped) stripped = nodes.slice(0, index);
      if (next) stripped?.push(next);
    });
    return stripped ?? nodes;
  }

  async function loadPersistedTreeChildren(node: TreeNode, cacheKey: string, load: TreeNodeLoadHandle, options?: { freshOnly?: boolean; background?: boolean; isCurrent?: () => boolean; acceptChildren?: (children: TreeNode[]) => boolean }): Promise<PersistedTreeChildrenLoadResult> {
    const trace = createMetadataLoadTrace({
      kind: "persisted-tree-cache",
      connectionId: node.connectionId,
      database: node.database,
      schema: node.schema,
      nodeKind: node.type,
      extra: { cacheKey },
    });
    const payload = await api.loadSchemaCache<unknown>(cacheKey).catch(() => null);
    const decoded = decodeSchemaTreeCache<TreeNode[]>(payload);
    if (!decoded || (options?.freshOnly && (decoded.isStale || (payload as { version?: unknown })?.version !== 3)) || options?.isCurrent?.() === false || options?.acceptChildren?.(decoded.children) === false) {
      logMetadataLoadTrace(metadataTraceLogger, trace, "cache-miss", { cacheStatus: "miss" });
      return { hit: false, isStale: false };
    }
    const config = node.connectionId ? getConfig(node.connectionId) : undefined;
    const cachedOwner = { ...node, children: normalizeCataloglessDatabaseNodes(stripTreeNodeExpansionState(expandCachedObjectBrowserNodes(decoded.children))) };
    reprojectNavigationPresentation(cachedOwner, false);
    const cachedChildren = cachedOwner.children;
    const childrenWithLinkedServers = node.type === "connection" && node.connectionId ? ensureSqlServerLinkedRootNode(node.connectionId, cachedChildren, config) : cachedChildren;
    if (node.type === "connection" && !hasConnectionMetadataChildren(childrenWithLinkedServers)) {
      logMetadataLoadTrace(metadataTraceLogger, trace, "cache-miss", { cacheStatus: "miss", resultCount: 0 });
      return { hit: false, isStale: false };
    }
    // Gate cache apply on the same per-node generation as network apply — connection
    // revision alone is not enough when a newer force-load supersedes this handle.
    const targetNode = treeNodeLoadTarget(load);
    if (!targetNode) {
      logMetadataLoadTrace(metadataTraceLogger, trace, "cache-miss", { cacheStatus: "miss" });
      return { hit: false, isStale: false };
    }
    const normalizedChildren = sortSidebarTreeChildrenForParent(targetNode, childrenWithLinkedServers, config?.db_type);
    setChildren(targetNode, targetNode.type === "connection" && targetNode.connectionId ? withSavedSqlRoot(targetNode.connectionId, normalizedChildren, targetNode) : normalizedChildren);
    if (!options?.background) targetNode.isExpanded = true;
    logMetadataLoadTrace(metadataTraceLogger, trace, "cache-hit", {
      cacheStatus: decoded.isStale ? "stale" : "hit",
      resultCount: normalizedChildren.length,
      stale: decoded.isStale,
    });
    return { hit: true, isStale: decoded.isStale };
  }

  function isTdengineTableGroup(node: TreeNode): boolean {
    return node.type === "group-tables" && !!node.connectionId && getConfig(node.connectionId)?.db_type === "tdengine";
  }

  function replaceLoadedPartitionGroups(targetNode: TreeNode, children: TreeNode[]) {
    // setChildren preserves expanded table subtrees. For an authoritative
    // first page, keep their unrelated metadata/expansion, but replace
    // partition membership so old children cannot shadow the new page.
    for (const child of children) {
      if (child.type !== "table") continue;
      const old = findNode(targetNode.children ?? [], child.id);
      if (!old) continue;
      const oldGroups = tablePartitionGroups(old);
      const nextGroups = tablePartitionGroups(child);
      for (const group of oldGroups) {
        forgetLoadedChildrenIdsForSubtree(group);
        treeNodeLoads.invalidatePrefix(group.id);
      }
      for (const group of nextGroups) {
        const previous = oldGroups.find((candidate) => candidate.id === group.id);
        if (previous) group.isExpanded = previous.isExpanded;
      }
      old.children = [...(old.children ?? []).filter((node) => node.type !== "group-partitions"), ...nextGroups];
      old.hiddenChildren = [...(old.hiddenChildren ?? []).filter((node) => node.type !== "group-partitions"), ...nextGroups];
    }
  }

  function isNativePostgresTreeConfig(config: ConnectionConfig | undefined): boolean {
    return pagesTablePartitionsWithRootPage(config) && !config?.connection_string?.trim().toLowerCase().startsWith("jdbc:");
  }

  function isPostgresTreeParent(node: TreeNode): boolean {
    return !!node.connectionId && isNativePostgresTreeConfig(getConfig(node.connectionId)) && (node.type === "group-tables" || ((node.type === "schema" || node.type === "database") && useSettingsStore().editorSettings.sidebarObjectDisplay === "simple"));
  }

  function isReusableTreeParent(node: TreeNode): boolean {
    return isTdengineTableGroup(node) || isPostgresTreeParent(node);
  }

  // Captured before I/O: a response must not adopt a newer configuration/filter
  // or metadata revision after a refresh, disconnect, or search transition.
  function postgresTreeScopeGuard(node: TreeNode, includeConnectionLifetime = true): () => boolean {
    if (!isPostgresTreeParent(node)) return () => true;
    const connectionId = node.connectionId!;
    const fingerprint = connectionConfigFingerprint(getConfig(connectionId)!);
    const revision = reusableTreeCacheRevision(node);
    const stateRevision = connectionStateRevision(connectionId);
    const search = sidebarSearchQuery.value;
    const scopedSearch = sidebarTableSearchQueries.value[node.id];
    const display = useSettingsStore().editorSettings.sidebarObjectDisplay;
    const filter = () => JSON.stringify(activeTableNameFilterForScope({ ...node, nodeKind: node.type === "group-tables" ? node.type : "simple-tables" }));
    const originalFilter = filter();
    return () => {
      const config = getConfig(connectionId);
      return (
        !!config &&
        (!includeConnectionLifetime || (connectedIds.value.has(connectionId) && revision === reusableTreeCacheRevision(node) && stateRevision === connectionStateRevision(connectionId))) &&
        connectionConfigFingerprint(config) === fingerprint &&
        search === sidebarSearchQuery.value &&
        scopedSearch === sidebarTableSearchQueries.value[node.id] &&
        display === useSettingsStore().editorSettings.sidebarObjectDisplay &&
        originalFilter === filter()
      );
    };
  }

  async function hydratePostgresTree(node: TreeNode, cacheKey: string): Promise<"hit" | "miss" | "cancelled"> {
    // A disconnected initial expansion must reach ensureConnected, not be
    // mistaken for cancellation of a hydration that started while connected.
    if (!node.connectionId || !connectedIds.value.has(node.connectionId)) return "miss";
    const isCurrent = postgresTreeScopeGuard(node);
    const epoch = treeNodeLoads.observe(node.id);
    // A preceding page save owns its generation until it settles. Wait before
    // starting hydration, while still honoring cancellation during that wait.
    await reusableTreeCacheWrites.get(cacheKey);
    if (!epoch.isCurrent() || !isCurrent()) return "cancelled";
    if (isTreeNodeChildrenLoaded(node.id)) return "miss";
    const load = beginTreeNodeLoad(node);
    try {
      const revision = reusableTreeCacheRevision(node);
      const result = (reusableTreeCacheSavedRevisions.get(cacheKey) ?? 0) === revision ? await loadPersistedTreeChildren(node, cacheKey, load, { freshOnly: true, isCurrent, acceptChildren: (children) => isReusableTreeSnapshot(node, children) }) : { hit: false };
      if (!treeNodeLoadTarget(load) || !isCurrent()) return "cancelled";
      if (!result.hit) return "miss";
      node.objectCount = node.children?.filter((child) => child.type !== "load-more").length;
      forgetFilteredObjectGroupChildren(node.id);
      return "hit";
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  function reusableTreeCacheRevision(node: TreeNode): number {
    return node.connectionId ? (reusableTreeCacheRevisions.get(node.connectionId) ?? 0) : 0;
  }

  function isReusableTreeSnapshot(parent: TreeNode, children: TreeNode[]): boolean {
    const pending: unknown[] = [...children];
    while (pending.length) {
      const value = pending.pop();
      if (!value || typeof value !== "object") return false;
      const node = value as TreeNode;
      if (typeof node.id !== "string" || typeof node.type !== "string" || typeof node.label !== "string") return false;
      if (node.connectionId !== parent.connectionId || node.database !== parent.database) return false;
      if (isPostgresTreeParent(parent) && node.schema !== parent.schema) return false;
      if (node.type === "load-more") {
        const cursor = node.loadMore;
        if (!cursor || cursor.parentId !== parent.id || !Number.isSafeInteger(cursor.offset) || cursor.offset <= 0 || !Number.isSafeInteger(cursor.pageSize) || cursor.pageSize <= 0 || cursor.searchFilter || cursor.searchQuery) return false;
      }
      if (node.type === "group-partitions" && (!Array.isArray(node.children) || node.objectCount !== node.children.filter((child) => child?.type === "table").length)) return false;
      for (const descendants of [node.children, node.hiddenChildren]) {
        if (descendants === undefined) continue;
        if (!Array.isArray(descendants)) return false;
        for (const child of descendants) pending.push(child);
      }
    }
    return true;
  }

  async function savePersistedTreeChildren(cacheKey: string, children: TreeNode[], parent?: TreeNode) {
    if (parent && isPostgresTreeParent(parent) && activeTableNameFilterForScope({ ...parent, nodeKind: parent.type === "group-tables" ? parent.type : "simple-tables" })) return;
    // 分组是显示层投影，绝不写入元数据缓存——否则重启后会随缓存复现。
    const cacheChildren = stripTableVGroupsFromChildren(children);
    const payload = encodeSchemaTreeCache(stripTreeNodeExpansionState(stripDatabaseSavedSqlTreeNodes(cacheChildren)));
    if (!parent || !isReusableTreeParent(parent)) {
      await api.saveSchemaCache(cacheKey, payload).catch(() => undefined);
      return;
    }
    const revision = reusableTreeCacheRevision(parent);
    const pgIsCurrent = postgresTreeScopeGuard(parent);
    const isCurrent = () => isReusableTreeParent(parent) && revision === reusableTreeCacheRevision(parent) && pgIsCurrent();
    const pending = (reusableTreeCacheWrites.get(cacheKey) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        if (!isCurrent()) return;
        // A failed save must not make an older snapshot reusable in this session.
        reusableTreeCacheSavedRevisions.set(cacheKey, -1);
        try {
          await api.saveSchemaCache(cacheKey, payload);
          if (!isCurrent()) {
            // Invalidation can finish while this backend save is in flight. Delete
            // its late result *before* a newer queued save, never after it.
            await api.deleteSchemaCachePrefix(cacheKey).catch(() => undefined);
            return;
          }
          reusableTreeCacheSavedRevisions.set(cacheKey, revision);
        } catch {
          // Tree loading remains usable if persistence is unavailable.
        }
      });
    reusableTreeCacheWrites.set(cacheKey, pending);
    try {
      await pending;
    } finally {
      if (reusableTreeCacheWrites.get(cacheKey) === pending) reusableTreeCacheWrites.delete(cacheKey);
    }
  }

  function sidebarTableSearchTreeCacheKey(parent: TreeNode): string | null {
    if (!parent.connectionId || !hasTreeNodeDatabaseContext(parent)) return null;
    if (sidebarIndexedObjectGroupTypes.has(parent.type)) return objectGroupCacheKey(parent);
    if (parent.type !== "database" && parent.type !== "schema" && parent.type !== "linked-server-schema") return null;
    const simpleObjectDisplay = sidebarNavigationSettings(useSettingsStore().editorSettings, parent.connectionId).sidebarObjectDisplay === "simple";
    const cacheVersion = ownerAwareMetadataCacheVersion(getConfig(parent.connectionId), simpleObjectDisplay ? "objects-simple-v9" : "objects-grouped-v9", parent.schema);
    return schemaCacheKey(parent.connectionId, parent.database, parent.schema || "", cacheVersion);
  }

  function sidebarTableSearchIndexCacheKey(parent: TreeNode): string | null {
    const treeCacheKey = sidebarTableSearchTreeCacheKey(parent);
    if (!treeCacheKey) return null;
    // Catalog-capable databases may expose the same database name in several
    // catalogs. Their metadata tree cache keys predate catalog support, so use
    // the complete scope identity for the table index without changing those
    // shared metadata-cache formats. Catalogless scopes keep the v1 key so
    // indexes created before the regex-search manifest remain discoverable.
    if (parent.catalog) return schemaCacheKey(parent.connectionId || "", parent.catalog, parent.database || "", parent.schema || "", parent.type, "table-search-index-v2");
    return `${treeCacheKey}:table-search-index-v1`;
  }

  function getSidebarTableSearchIndexMemoryCache(cacheKey: string): SidebarTableSearchIndexCacheEntry | undefined {
    if (!sidebarTableSearchIndexCache.has(cacheKey)) return undefined;
    const cached = sidebarTableSearchIndexCache.get(cacheKey)!;
    const current = cached.stale || Date.now() >= cached.staleAt ? { ...cached, stale: true } : cached;
    sidebarTableSearchIndexCache.delete(cacheKey);
    sidebarTableSearchIndexCache.set(cacheKey, current);
    return current;
  }

  function setSidebarTableSearchIndexMemoryCache(cacheKey: string, value: SidebarTableSearchIndexCacheEntry) {
    sidebarTableSearchIndexCache.delete(cacheKey);
    sidebarTableSearchIndexCache.set(cacheKey, value);
    while (sidebarTableSearchIndexCache.size > SIDEBAR_TABLE_SEARCH_INDEX_CACHE_MAX_ENTRIES) {
      const oldest = sidebarTableSearchIndexCache.keys().next().value;
      if (oldest === undefined) break;
      sidebarTableSearchIndexCache.delete(oldest);
    }
  }

  const sidebarTableSearchIndexManifestCacheKey = "dbx:sidebar-table-search-index-manifest-v1";

  function sidebarTableSearchIndexManifestEntry(parent: TreeNode, cacheKey: string): TableSearchIndexManifestEntry | null {
    if (!parent.connectionId || !hasTreeNodeDatabaseContext(parent) || !parent.type) return null;
    const identity: SidebarRegexScopeIdentity = {
      connectionId: parent.connectionId,
      database: parent.database,
      schema: parent.schema,
      catalog: parent.catalog,
      nodeType: parent.type,
    };
    const findPath = (nodes: TreeNode[], targetId: string, path: TreeNode[] = []): TreeNode[] | null => {
      for (const node of nodes) {
        const next = [...path, node];
        if (node.id === targetId) {
          // Same-id nodes can exist in other branches; only the node matching
          // the full database context is the index parent we registered.
          if (nodeMatchesRegexScopeIdentity(node, targetId, identity)) return next;
          continue;
        }
        if (node.children) {
          const found = findPath(node.children, targetId, next);
          if (found) return found;
        }
      }
      return null;
    };
    const path = findPath(treeNodes.value, parent.id)?.map((node) => ({
      id: node.id,
      label: node.label,
      type: node.type,
      ...(node.connectionId ? { connectionId: node.connectionId } : {}),
      ...(node.database !== undefined ? { database: node.database } : {}),
      ...(node.catalog !== undefined ? { catalog: node.catalog } : {}),
      ...(node.schema !== undefined ? { schema: node.schema } : {}),
      ...(node.linkedServer !== undefined ? { linkedServer: node.linkedServer } : {}),
      ...(node.linkedCatalog !== undefined ? { linkedCatalog: node.linkedCatalog } : {}),
      ...(node.linkedSchema !== undefined ? { linkedSchema: node.linkedSchema } : {}),
    }));
    return {
      cacheKey,
      parentNodeId: parent.id,
      connectionId: parent.connectionId,
      database: parent.database,
      ...(parent.schema ? { schema: parent.schema } : {}),
      ...(parent.catalog ? { catalog: parent.catalog } : {}),
      nodeType: parent.type,
      ...(path ? { path } : {}),
    };
  }

  async function loadSidebarTableSearchIndexManifest(): Promise<TableSearchIndexManifestEntry[]> {
    if (sidebarTableSearchIndexManifest) return sidebarTableSearchIndexManifest;
    if (sidebarTableSearchIndexManifestInFlight) return sidebarTableSearchIndexManifestInFlight;
    const read = (async () => {
      const payload = await api.loadSchemaCache<unknown>(sidebarTableSearchIndexManifestCacheKey).catch(() => null);
      sidebarTableSearchIndexManifest = decodeTableSearchIndexManifest(payload);
      return sidebarTableSearchIndexManifest;
    })();
    sidebarTableSearchIndexManifestInFlight = read;
    try {
      return await read;
    } finally {
      sidebarTableSearchIndexManifestInFlight = null;
    }
  }

  function sidebarTableSearchIndexConnectionGeneration(connectionId: string): number {
    return sidebarTableSearchIndexConnectionGenerations.get(connectionId) ?? 0;
  }

  function sidebarTableSearchIndexScopeGeneration(cacheKey: string): number {
    return sidebarTableSearchIndexScopeGenerations.get(cacheKey) ?? 0;
  }

  function sidebarTableSearchIndexGenerationIsCurrent(connectionId: string, cacheKey: string, connectionGeneration: number, scopeGeneration: number): boolean {
    return connectionGeneration === sidebarTableSearchIndexConnectionGeneration(connectionId) && scopeGeneration === sidebarTableSearchIndexScopeGeneration(cacheKey);
  }

  async function serializeSidebarTableSearchIndexPersistence(cacheKey: string, operation: () => Promise<void>): Promise<void> {
    const previous = sidebarTableSearchIndexPersistenceQueues.get(cacheKey) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(operation);
    sidebarTableSearchIndexPersistenceQueues.set(cacheKey, pending);
    try {
      await pending;
    } finally {
      if (sidebarTableSearchIndexPersistenceQueues.get(cacheKey) === pending) {
        sidebarTableSearchIndexPersistenceQueues.delete(cacheKey);
      }
    }
  }

  type SidebarTableSearchIndexScope = SidebarRegexScopeIdentity & {
    parentNodeId: string;
    cacheKey: string;
  };

  function sidebarTableSearchIndexScopeForNode(parent: TreeNode): SidebarTableSearchIndexScope | null {
    if (!parent.connectionId || !hasTreeNodeDatabaseContext(parent)) return null;
    const cacheKey = sidebarTableSearchIndexCacheKey(parent);
    if (!cacheKey) return null;
    return {
      parentNodeId: parent.id,
      connectionId: parent.connectionId,
      database: parent.database,
      schema: parent.schema,
      catalog: parent.catalog,
      nodeType: parent.type,
      cacheKey,
    };
  }

  function manifestTableSearchScopeMatchesTreeRefresh(scope: TableSearchIndexManifestEntry, node: TreeNode): boolean {
    if (!node.connectionId || scope.connectionId !== node.connectionId) return false;
    const pathMatch = scope.path?.some((pathNode) => pathNode.id === node.id && pathNode.type === node.type && pathNode.connectionId === node.connectionId && pathNode.database === node.database && pathNode.schema === node.schema && pathNode.catalog === node.catalog);
    if (pathMatch) return true;
    if (node.type === "connection") return true;
    if (node.type === "doris-catalog") return scope.catalog === node.catalog;
    if (node.type === "database") return scope.database === node.database && scope.catalog === node.catalog;
    if (node.type === "schema") return scope.database === node.database && scope.schema === node.schema && scope.catalog === node.catalog;
    if (node.type === "linked-server-schema" || sidebarIndexedObjectGroupTypes.has(node.type)) return nodeMatchesRegexScopeIdentity(node, scope.parentNodeId, scope);
    return false;
  }

  function collectActiveTableSearchScopes(node: TreeNode): SidebarTableSearchIndexScope[] {
    const scopes: SidebarTableSearchIndexScope[] = [];
    const visit = (current: TreeNode) => {
      if (sidebarTableSearchQueries.value[current.id]?.trim()) {
        const scope = sidebarTableSearchIndexScopeForNode(current);
        if (scope) scopes.push(scope);
      }
      for (const child of current.children ?? []) visit(child);
    };
    visit(node);
    return scopes;
  }

  function publishSidebarTableSearchIndexInvalidation(scopes: SidebarTableSearchIndexScope[]) {
    if (scopes.length === 0) return;
    sidebarTableSearchIndexInvalidation.value = {
      revision: sidebarTableSearchIndexInvalidation.value.revision + 1,
      scopes: scopes.map(({ cacheKey: _cacheKey, ...scope }) => scope),
    };
  }

  async function invalidateSidebarTableSearchIndexScopes(scopes: SidebarTableSearchIndexScope[], removeManifestScope: (scope: TableSearchIndexManifestEntry) => boolean): Promise<void> {
    const uniqueScopes = [...new Map(scopes.map((scope) => [scope.cacheKey, scope])).values()];
    if (uniqueScopes.length === 0) return;
    const cacheKeys = new Set(uniqueScopes.map((scope) => scope.cacheKey));
    for (const cacheKey of cacheKeys) {
      sidebarTableSearchIndexScopeGenerations.set(cacheKey, sidebarTableSearchIndexScopeGeneration(cacheKey) + 1);
      sidebarTableSearchIndexCache.delete(cacheKey);
      sidebarTableSearchIndexInFlight.delete(cacheKey);
      invalidateSidebarTableSearchBuild(cacheKey);
    }

    const deletePersisted = Promise.all(
      [...cacheKeys].map((cacheKey) =>
        serializeSidebarTableSearchIndexPersistence(cacheKey, async () => {
          await api.deleteSchemaCachePrefix(cacheKey).catch(() => undefined);
        }),
      ),
    );
    sidebarTableSearchIndexManifestWriteQueue = sidebarTableSearchIndexManifestWriteQueue.then(async () => {
      const manifest = await loadSidebarTableSearchIndexManifest();
      const nextManifest = manifest.filter((scope) => !cacheKeys.has(scope.cacheKey) && !removeManifestScope(scope));
      if (nextManifest.length === manifest.length) return;
      sidebarTableSearchIndexManifest = nextManifest;
      await api.saveSchemaCache(sidebarTableSearchIndexManifestCacheKey, encodeTableSearchIndexManifest(nextManifest)).catch(() => undefined);
    });
    await Promise.all([deletePersisted, sidebarTableSearchIndexManifestWriteQueue]);
    publishSidebarTableSearchIndexInvalidation(uniqueScopes);
  }

  async function invalidateSidebarTableSearchIndexesForConnection(connectionId: string, options: { preservePersisted?: boolean } = {}): Promise<void> {
    sidebarTableSearchIndexConnectionGenerations.set(connectionId, sidebarTableSearchIndexConnectionGeneration(connectionId) + 1);
    const rawPrefix = `${connectionId}:`;
    const encodedPrefix = `${schemaCacheKey(connectionId)}:`;
    const matchesConnectionCacheKey = (cacheKey: string) => cacheKey.startsWith(rawPrefix) || cacheKey.startsWith(encodedPrefix);
    for (const cacheKey of sidebarTableSearchIndexCache.keys()) {
      if (matchesConnectionCacheKey(cacheKey)) sidebarTableSearchIndexCache.delete(cacheKey);
    }
    for (const cacheKey of sidebarTableSearchIndexInFlight.keys()) {
      if (matchesConnectionCacheKey(cacheKey)) sidebarTableSearchIndexInFlight.delete(cacheKey);
    }
    const manifest = await loadSidebarTableSearchIndexManifest();
    const manifestScopes = manifest
      .filter((scope) => scope.connectionId === connectionId)
      .map((scope) => ({
        parentNodeId: scope.parentNodeId,
        connectionId: scope.connectionId,
        database: scope.database,
        schema: scope.schema,
        catalog: scope.catalog,
        nodeType: scope.nodeType,
        cacheKey: scope.cacheKey,
      }));
    const connectionNode = findConnectionNode(connectionId);
    const activeScopes = connectionNode ? collectActiveTableSearchScopes(connectionNode) : [];
    const buildingScopes = [...sidebarTableSearchBuildingScopes.values()].filter((scope) => scope.connectionId === connectionId);
    const scopes = [...manifestScopes, ...activeScopes, ...buildingScopes];
    if (options.preservePersisted) {
      // Closing a session must invalidate live reads and in-flight builders, but
      // the last-known table index remains useful to Quick Open while offline.
      for (const scope of scopes) invalidateSidebarTableSearchBuild(scope.cacheKey);
      publishSidebarTableSearchIndexInvalidation(scopes);
      return;
    }
    await invalidateSidebarTableSearchIndexScopes(scopes, (scope) => scope.connectionId === connectionId);
  }

  async function invalidateSidebarTableSearchIndexesForTreeRefresh(node: TreeNode): Promise<void> {
    const manifest = await loadSidebarTableSearchIndexManifest();
    const manifestScopes = manifest
      .filter((scope) => manifestTableSearchScopeMatchesTreeRefresh(scope, node))
      .map((scope) => ({
        parentNodeId: scope.parentNodeId,
        connectionId: scope.connectionId,
        database: scope.database,
        schema: scope.schema,
        catalog: scope.catalog,
        nodeType: scope.nodeType,
        cacheKey: scope.cacheKey,
      }));
    const activeScopes = collectActiveTableSearchScopes(node);
    const buildingScopes = [...sidebarTableSearchBuildingScopes.values()].filter((scope) => manifestTableSearchScopeMatchesTreeRefresh(scope, node));
    await invalidateSidebarTableSearchIndexScopes([...manifestScopes, ...activeScopes, ...buildingScopes], (scope) => manifestTableSearchScopeMatchesTreeRefresh(scope, node));
  }

  async function registerSidebarTableSearchIndexScope(parent: TreeNode, cacheKey: string): Promise<void> {
    const entry = sidebarTableSearchIndexManifestEntry(parent, cacheKey);
    if (!entry) return;
    const connectionId = entry.connectionId;
    const connectionGeneration = sidebarTableSearchIndexConnectionGeneration(connectionId);
    sidebarTableSearchIndexManifestWriteQueue = sidebarTableSearchIndexManifestWriteQueue.then(async () => {
      if (sidebarTableSearchIndexConnectionGeneration(connectionId) !== connectionGeneration || !connections.value.some((connection) => connection.id === connectionId)) return;
      const manifest = await loadSidebarTableSearchIndexManifest();
      if (sidebarTableSearchIndexConnectionGeneration(connectionId) !== connectionGeneration || !connections.value.some((connection) => connection.id === connectionId)) return;
      const matchesEntryScope = (item: TableSearchIndexManifestEntry) => item.parentNodeId === entry.parentNodeId && item.connectionId === entry.connectionId && item.database === entry.database && item.schema === entry.schema && item.catalog === entry.catalog && item.nodeType === entry.nodeType;
      const existing = manifest.find((item) => matchesEntryScope(item));
      if (existing?.cacheKey === entry.cacheKey) return;
      // Re-registering a scope after its cache-key format changes replaces the
      // old manifest entry, so stale and refreshed indexes are never merged.
      sidebarTableSearchIndexManifest = [...manifest.filter((item) => !matchesEntryScope(item)), entry];
      await api.saveSchemaCache(sidebarTableSearchIndexManifestCacheKey, encodeTableSearchIndexManifest(sidebarTableSearchIndexManifest)).catch(() => undefined);
    });
    await sidebarTableSearchIndexManifestWriteQueue;
  }

  async function readSidebarTableSearchIndexCache(cacheKey: string, scope: SidebarRegexScopeIdentity): Promise<SidebarTableSearchIndexCacheEntry> {
    const { connectionId } = scope;
    if (sidebarTableSearchIndexDeletedConnections.has(connectionId)) return { entries: null, stale: false, staleAt: Date.now() };
    const cached = getSidebarTableSearchIndexMemoryCache(cacheKey);
    if (cached !== undefined) return cached;
    const pending = sidebarTableSearchIndexInFlight.get(cacheKey);
    if (pending) return pending;
    const connectionGeneration = sidebarTableSearchIndexConnectionGeneration(connectionId);
    const scopeGeneration = sidebarTableSearchIndexScopeGeneration(cacheKey);
    const updates = sidebarTableCommentUpdates.begin();
    const read = (async () => {
      // Reads started after a comment update must see its queued persisted row.
      await sidebarTableSearchIndexPersistenceQueues.get(cacheKey)?.catch(() => undefined);
      const decoded = decodeSchemaTreeCache<TreeNode[]>(await api.loadSchemaCache<unknown>(cacheKey).catch(() => null));
      const index = decoded?.tableSearchIndex;
      const entries = index
        ? index.entries.map((entry) => ({
            name: entry.name,
            table_type: entry.tableType,
            ...(entry.comment !== undefined ? { comment: entry.comment } : {}),
            ...(entry.schema !== undefined ? { schema: entry.schema } : {}),
            ...(entry.parentSchema !== undefined ? { parent_schema: entry.parentSchema } : {}),
            ...(entry.parentName !== undefined ? { parent_name: entry.parentName } : {}),
          }))
        : null;
      const indexedAt = index ? Date.parse(index.indexedAt) : Number.NaN;
      const value = { entries: entries && updates.patchEntries(scope, entries), stale: decoded?.isStale ?? false, staleAt: Number.isFinite(indexedAt) ? indexedAt + SCHEMA_TREE_CACHE_TTL_MS : Date.now() };
      if (!sidebarTableSearchIndexGenerationIsCurrent(connectionId, cacheKey, connectionGeneration, scopeGeneration)) return { entries: null, stale: false, staleAt: Date.now() };
      setSidebarTableSearchIndexMemoryCache(cacheKey, value);
      return value;
    })();
    sidebarTableSearchIndexInFlight.set(cacheKey, read);
    try {
      return await read;
    } finally {
      updates.finish();
      if (sidebarTableSearchIndexInFlight.get(cacheKey) === read) sidebarTableSearchIndexInFlight.delete(cacheKey);
    }
  }

  function findSidebarTreeNodeByIdentity(parentNodeId: string, identity: SidebarRegexScopeIdentity): TreeNode | null {
    const path = findNodePathByIdentity(treeNodes.value, parentNodeId, identity);
    return path?.[path.length - 1] ?? null;
  }

  async function loadSidebarTableSearchIndex(parentNodeId: string, identity?: SidebarRegexScopeIdentity): Promise<TableInfo[] | null> {
    // The identity disambiguates same-id nodes (e.g. database "a:b" vs schema
    // "b" under database "a") so the correct cache key is read and registered.
    const parent = identity ? findSidebarTreeNodeByIdentity(parentNodeId, identity) : findNode(treeNodes.value, parentNodeId);
    if (!parent) return null;
    const cacheKey = sidebarTableSearchIndexCacheKey(parent);
    if (!cacheKey) return null;
    const scope = { connectionId: parent.connectionId || "", database: parent.database ?? "", schema: parent.schema, catalog: parent.catalog, nodeType: parent.type };
    const updates = sidebarTableCommentUpdates.begin();
    try {
      const { entries } = await readSidebarTableSearchIndexCache(cacheKey, scope);
      if (entries) await registerSidebarTableSearchIndexScope(parent, cacheKey);
      return entries && updates.patchEntries(scope, entries);
    } finally {
      updates.finish();
    }
  }

  async function loadSidebarTableSearchIndexScopes(includeScope: (scope: TableSearchIndexManifestEntry) => boolean = () => true): Promise<Array<{ scope: TableSearchIndexManifestEntry; entries: TableInfo[]; stale: boolean }>> {
    const updates = sidebarTableCommentUpdates.begin();
    try {
      const manifest = await loadSidebarTableSearchIndexManifest();
      const scopes: Array<{ scope: TableSearchIndexManifestEntry; entries: TableInfo[]; stale: boolean }> = [];
      for (const scope of manifest) {
        if (!includeScope(scope)) continue;
        const cached = await readSidebarTableSearchIndexCache(scope.cacheKey, scope);
        if (cached.entries) scopes.push({ scope, entries: cached.entries, stale: cached.stale });
      }
      return scopes.map((result) => ({ ...result, entries: updates.patchEntries(result.scope, result.entries) }));
    } finally {
      updates.finish();
    }
  }

  async function ensureSidebarTableSearchIndex(parentNodeId: string, query: string, identity?: SidebarRegexScopeIdentity, options?: { refresh?: boolean; connectedOnly?: boolean }): Promise<TableInfo[] | null> {
    const parent = identity ? findSidebarTreeNodeByIdentity(parentNodeId, identity) : findNode(treeNodes.value, parentNodeId);
    if (!parent) return null;
    const cacheKey = sidebarTableSearchIndexCacheKey(parent);
    if (!cacheKey) return null;
    return loadOrBuildSidebarTableSearchIndex(
      cacheKey,
      query,
      () => loadSidebarTableSearchIndex(parentNodeId, identity),
      () => (options?.connectedOnly && !connectedIds.value.has(parent.connectionId || "") ? Promise.resolve(null) : refreshSidebarTableSearchIndex(parentNodeId, identity)),
      options?.refresh,
    );
  }

  async function refreshSidebarTableSearchIndex(parentNodeId: string, identity?: SidebarRegexScopeIdentity): Promise<TableInfo[] | null> {
    const parent = identity ? findSidebarTreeNodeByIdentity(parentNodeId, identity) : findNode(treeNodes.value, parentNodeId);
    const scope = parent && sidebarTableSearchIndexScopeForNode(parent);
    if (!scope) return null;
    sidebarTableSearchBuildingScopes.set(scope.cacheKey, scope);
    const updates = sidebarTableCommentUpdates.begin();
    try {
      return await buildSidebarTableSearchIndex(parentNodeId, identity, updates);
    } finally {
      updates.finish();
      if (sidebarTableSearchBuildingScopes.get(scope.cacheKey) === scope) sidebarTableSearchBuildingScopes.delete(scope.cacheKey);
    }
  }

  /**
   * One schema a table-search index has to walk, split into the schema to query
   * with and the schema to attribute rows to. The two are the same everywhere
   * except the database-name fallback of a schema-less node: flat engines
   * (MySQL-style) still query with the database name but their rows must stay
   * unattributed, because the live tree resolves no node schema for them.
   */
  interface SidebarTableSearchIndexSchemaScope {
    querySchema: string;
    attribution?: string;
  }

  /**
   * Schema scopes a table-search index has to walk so every entry can be attributed.
   *
   * A schema-scoped node knows its schema. A schema-less node can only attribute
   * rows for schemas it has already listed, so it uses its loaded schema children
   * (no extra round trip) and otherwise falls back to the database name, where a
   * schema and a database are the same thing (MySQL/SQLite). `parent_schema` is
   * never an option: drivers use it for the partitioned parent table (#14316).
   */
  function sidebarTableSearchIndexSchemas(parent: TreeNode): SidebarTableSearchIndexSchemaScope[] {
    const scopeSchema = parent.schema?.trim();
    if (scopeSchema) return [{ querySchema: scopeSchema, attribution: scopeSchema }];
    const loadedSchemas = [
      ...new Set(
        (parent.children ?? [])
          .filter((child) => child.type === "schema" || child.type === "linked-server-schema")
          .map((child) => child.schema?.trim())
          .filter((schema): schema is string => !!schema),
      ),
    ];
    // Hundreds of schemas would turn one index build into hundreds of round
    // trips; stay unattributed there and let the live tree answer instead.
    if (loadedSchemas.length > 0 && loadedSchemas.length <= SIDEBAR_TABLE_SEARCH_INDEX_MAX_SCHEMA_SCOPES) return loadedSchemas.map((schema) => ({ querySchema: schema, attribution: schema }));
    // No loaded schema to query with: the database name is the query schema on
    // drivers where the two are the same thing.
    if (!parent.database) return [];
    // Attribution is gated on the live tree's own resolution: stamp the database
    // as the owning schema only where connectionObjectTreeNodeSchema also puts it
    // on the node (the database IS the schema, e.g. SQLite). Flat trees (MySQL)
    // carry no node schema, so their live table ids have no schema infix; a
    // stamped index row would build child ids with a `${database}:` infix that
    // never matches a live child, and the global-search merge — which dedupes by
    // node id — appended every indexed table next to its live copy.
    // Dropping only the attribution keeps the query intact, and `schema.table`
    // queries still match through the parent node's own database in
    // filterLocallySearchedTables' scopeMatches fallback.
    const databaseIsSchema = !!connectionObjectTreeNodeSchema(getConfig(parent.connectionId || ""), parent.database, undefined);
    return [{ querySchema: parent.database, ...(databaseIsSchema ? { attribution: parent.database } : {}) }];
  }

  async function buildSidebarTableSearchIndex(parentNodeId: string, identity: SidebarRegexScopeIdentity | undefined, updates: ReturnType<typeof sidebarTableCommentUpdates.begin>): Promise<TableInfo[] | null> {
    const parent = identity ? findSidebarTreeNodeByIdentity(parentNodeId, identity) : findNode(treeNodes.value, parentNodeId);
    if (!parent?.connectionId || !hasTreeNodeDatabaseContext(parent)) return [];
    const connectionId = parent.connectionId;
    const commentScope = { connectionId, database: parent.database, schema: parent.schema, catalog: parent.catalog };
    // 搜索是后台投影，不得替用户建连：用户在侧栏显式关闭过的连接在这里直接放弃索引
    // （返回 null，UI 退回"只过滤已加载的表"），而不是把它连回来。这里不能抛
    // `skipIfClosedByUser` 那个错误——输入路径（loadLocalTableSearchResults）没有 catch，
    // 抛出会变成未处理的 Promise 拒绝。
    if (isConnectionClosedByUser(connectionId)) return null;
    const cacheKey = sidebarTableSearchIndexCacheKey(parent);
    if (!cacheKey) return [];
    const connectionGeneration = sidebarTableSearchIndexConnectionGeneration(connectionId);
    const scopeGeneration = sidebarTableSearchIndexScopeGeneration(cacheKey);
    await ensureConnected(connectionId);
    const config = getConfig(connectionId);
    const objectTypes = sidebarIndexedObjectGroupTypes.has(parent.type) ? (objectTypesForGroupNode(parent.type) ?? undefined) : undefined;
    const pageSize = sidebarObjectGroupPageSize();
    // 搜索索引必须与连接的表过滤器保持一致：用户右键设置的过滤条件在正常加载路径
    // 由服务端（SQL LIKE）执行，索引若不带同一过滤器，过滤掉的表就会在搜索时重新出现。
    // scope 的各字段与保存过滤器的 tableNameFilterScopeForNode 使用同一节点，键必须一致。
    const tableNameFilter = effectiveTableNameFilterForNode(
      parent,
      activeTableNameFilterForScope({
        connectionId,
        database: parent.database,
        schema: parent.schema,
        nodeKind: parent.type,
        catalog: parent.catalog,
      }),
    );
    const entries: TableInfo[] = [];
    const indexSchemas = sidebarTableSearchIndexSchemas(parent);
    const completeDirectory = indexSchemas.length === 1 ? completeRelationalDirectoryObjects(parent, objectTypes ?? sidebarObjectTypesForScope(config, parent.database, parent.schema).filter((type) => type === "TABLE" || type === "VIEW" || type === "MATERIALIZED_VIEW")) : undefined;
    if (completeDirectory) {
      const attribution = indexSchemas[0]?.attribution;
      for (const object of completeDirectory) {
        entries.push({
          name: object.name,
          table_type: object.object_type,
          comment: object.comment,
          ...(attribution ? { schema: attribution } : {}),
          ...(object.parent_schema !== undefined ? { parent_schema: object.parent_schema } : {}),
          ...(object.parent_name !== undefined ? { parent_name: object.parent_name } : {}),
        });
      }
    }
    for (const { querySchema: scopeQuerySchema, attribution } of completeDirectory ? [] : indexSchemas) {
      const querySchema = connectionObjectTreeQuerySchema(config, parent.database, scopeQuerySchema || undefined);
      for (let offset = 0; ; offset += pageSize) {
        if (!sidebarTableSearchIndexGenerationIsCurrent(connectionId, cacheKey, connectionGeneration, scopeGeneration)) return [];
        const page = await listTablesWithOptionalTableNameFilter(connectionId, parent.database, querySchema, undefined, pageSize, offset, objectTypes, parent.catalog, tableNameFilter);
        entries.push(...page.map((row) => (attribution ? { ...row, schema: attribution } : row)));
        if (page.length < pageSize) break;
      }
    }
    const deduped = [...new Map(entries.map((entry) => [`${entry.schema ?? ""}\0${entry.table_type}\0${entry.name}\0${entry.parent_schema ?? ""}\0${entry.parent_name ?? ""}`, entry])).values()];
    const tableSearchIndex = {
      version: 4 as const,
      complete: true as const,
      indexedAt: new Date().toISOString(),
      entries: deduped.map((entry) => ({
        name: entry.name,
        tableType: entry.table_type,
        ...(entry.comment !== undefined ? { comment: entry.comment } : {}),
        ...(entry.schema ? { schema: entry.schema } : {}),
        ...(entry.parent_schema !== undefined ? { parentSchema: entry.parent_schema } : {}),
        ...(entry.parent_name !== undefined ? { parentName: entry.parent_name } : {}),
      })),
    };
    if (!sidebarTableSearchIndexGenerationIsCurrent(connectionId, cacheKey, connectionGeneration, scopeGeneration)) return [];
    let indexIsCurrent = false;
    await serializeSidebarTableSearchIndexPersistence(cacheKey, async () => {
      if (!sidebarTableSearchIndexGenerationIsCurrent(connectionId, cacheKey, connectionGeneration, scopeGeneration)) return;
      await api.saveSchemaCache(cacheKey, encodeSchemaTreeCache<TreeNode[]>([], Date.now(), updates.patchIndex(commentScope, tableSearchIndex))).catch(() => undefined);
      if (!sidebarTableSearchIndexGenerationIsCurrent(connectionId, cacheKey, connectionGeneration, scopeGeneration)) {
        await api.deleteSchemaCachePrefix(cacheKey).catch(() => undefined);
        return;
      }
      indexIsCurrent = true;
    });
    if (!indexIsCurrent || !sidebarTableSearchIndexGenerationIsCurrent(connectionId, cacheKey, connectionGeneration, scopeGeneration)) return [];
    await registerSidebarTableSearchIndexScope(parent, cacheKey);
    if (!sidebarTableSearchIndexGenerationIsCurrent(connectionId, cacheKey, connectionGeneration, scopeGeneration)) return [];
    const updatedEntries = updates.patchEntries(commentScope, deduped);
    setSidebarTableSearchIndexMemoryCache(cacheKey, { entries: updatedEntries, stale: false, staleAt: Date.now() + SCHEMA_TREE_CACHE_TTL_MS });
    return updatedEntries;
  }

  async function savePersistedConnectionTreeChildren(cacheKey: string, children: TreeNode[]) {
    const metadataChildren = connectionMetadataChildren(children);
    if (metadataChildren.length === 0) return;
    await savePersistedTreeChildren(cacheKey, metadataChildren);
  }

  function connectionRootCacheKey(connectionId: string, config: ConnectionConfig | undefined): string | null {
    if (!config || connectionIsDorisFamilyCatalogCapable(config)) return null;
    if (config.db_type === "duckdb") return schemaCacheKey(connectionId, "duckdb-root-visibility-v1", JSON.stringify(config.schema_visibility?.databases.main) ?? "legacy");
    if (connectionUsesVisibleSchemaFilter(config)) {
      const database = config.database || "";
      return schemaCacheKey(connectionId, database, "schemas-visibility-v1", JSON.stringify(config.schema_visibility?.databases[database]) ?? "legacy");
    }
    // v4 includes per-database compatibilityMode used by openGauss A-mode
    // capabilities, and keys the "show system databases" flag: MySQL-family
    // connections lift the frontend database blacklist with it, so a cached
    // (filtered) child list must not be served after the setting changes.
    return schemaCacheKey(connectionId, "databases-v4", config.show_system_schemas === true ? "show-system" : "hide-system");
  }

  async function hydrateTreeNodeFromCache(node: TreeNode | null, cacheKey: string | null): Promise<boolean> {
    if (!node || !cacheKey || loadedTreeNodeChildrenIds.value.has(node.id)) return false;
    const load = beginTreeNodeLoad(node);
    try {
      return (await loadPersistedTreeChildren(node, cacheKey, load)).hit;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function hydrateConnectionRootFromCache(connectionId: string, config: ConnectionConfig | undefined): Promise<boolean> {
    return hydrateTreeNodeFromCache(findConnectionNode(connectionId), connectionRootCacheKey(connectionId, config));
  }

  function isTreeNodeLoadedChildrenUsable(node: TreeNode): boolean {
    const sidebarObjectDisplay = sidebarNavigationSettings(useSettingsStore().editorSettings, node.connectionId).sidebarObjectDisplay;
    if (!treeNodeLoadedChildrenContentPresent(node, sidebarObjectDisplay)) return false;
    if (simpleModeEmptyShellNeedsConfirmedLoad(node, sidebarObjectDisplay) && !confirmedEmptyTreeNodeIds.value.has(node.id)) {
      return false;
    }
    return true;
  }

  function canUseLoadedTreeNodeToggle(node: TreeNode): boolean {
    return loadedTreeNodeChildrenIds.value.has(node.id) && isTreeNodeLoadedChildrenUsable(node);
  }

  function useCachedChildren(node: TreeNode, options: LoadTreeOptions | undefined, load: TreeNodeLoadHandle): boolean {
    if (options?.force || !loadedTreeNodeChildrenIds.value.has(node.id)) return false;
    if (!load.isCurrent()) return false;
    if (node.type === "connection" && node.connectionId) {
      if (!hasConnectionMetadataChildren(node.children)) {
        clearLoadedChildrenCache(node.id);
        return false;
      }
      const normalizedChildren = sortSidebarTreeChildrenForParent(node, withSavedSqlRoot(node.connectionId, node.children || [], node), getConfig(node.connectionId)?.db_type);
      const liveNode = treeNodeLoadTarget(load);
      if (!liveNode) return false;
      setChildren(liveNode, normalizedChildren);
      if (!options?.background) liveNode.isExpanded = true;
    } else if (!isTreeNodeLoadedChildrenUsable(node)) {
      clearLoadedChildrenCache(node.id);
      return false;
    }
    const liveNode = treeNodeLoadTarget(load);
    if (!liveNode) return false;
    if (!options?.background) liveNode.isExpanded = true;
    return true;
  }

  function isSidebarSearchQueryChanged(options?: LoadTreeOptions) {
    return options?.expectedSidebarSearchQuery !== undefined && (sidebarSearchQuery.value || "") !== options.expectedSidebarSearchQuery;
  }

  function isSidebarTableSearchQueryChanged(options?: LoadTreeOptions) {
    if (!options?.sidebarTableSearchParentId || options.expectedSidebarTableSearchQuery === undefined) return false;
    return (sidebarTableSearchQueries.value[options.sidebarTableSearchParentId]?.trim() || "") !== options.expectedSidebarTableSearchQuery;
  }

  function activeTreeLoadSearchFilter(options?: LoadTreeOptions): string {
    return (options?.searchFilter ?? sidebarSearchQuery.value) || "";
  }

  function isTreeLoadSearchChanged(searchFilter: string, options?: LoadTreeOptions): boolean {
    if (options?.sidebarTableSearchParentId) return isSidebarTableSearchQueryChanged(options);
    if (isSidebarSearchQueryChanged(options)) return true;
    if (options?.allowGlobalSearchMismatch) return false;
    return (sidebarSearchQuery.value || "") !== searchFilter;
  }

  function isTreeNodeChildrenLoaded(nodeId: string): boolean {
    return loadedTreeNodeChildrenIds.value.has(nodeId);
  }

  // Collapsing a node only hides it — its loaded children stay in memory, so a
  // long browsing session accumulates every schema the user ever expanded and
  // the webview creeps upward. When a *large* subtree is collapsed we drop its
  // children so the memory is reclaimed; re-expanding reloads them (fast, from
  // the schema cache). Small subtrees are kept so routine expand/collapse stays
  // instant and never triggers a reload.
  const RELEASE_COLLAPSED_SUBTREE_MIN_DESCENDANTS = 400;

  function countTreeNodeDescendants(node: TreeNode, cap: number): number {
    let count = 0;
    const stack: TreeNode[] = [...(node.children ?? [])];
    while (stack.length) {
      const current = stack.pop()!;
      count += 1;
      if (count >= cap) return count;
      if (current.children?.length) stack.push(...current.children);
    }
    return count;
  }

  function forgetLoadedChildrenIdsForSubtree(node: TreeNode) {
    loadedTreeNodeChildrenIds.value.delete(node.id);
    confirmedEmptyTreeNodeIds.value.delete(node.id);
    for (const child of node.children ?? []) {
      forgetLoadedChildrenIdsForSubtree(child);
    }
  }

  // Returns true when the collapsed node's children were released. Caller should
  // have already set node.isExpanded = false. Re-expanding reloads on demand
  // because the node id is removed from loadedTreeNodeChildrenIds.
  function releaseCollapsedTreeNodeChildren(nodeId: string): boolean {
    const node = findNode(treeNodes.value, nodeId);
    if (!node?.children?.length) return false;
    if (countTreeNodeDescendants(node, RELEASE_COLLAPSED_SUBTREE_MIN_DESCENDANTS) < RELEASE_COLLAPSED_SUBTREE_MIN_DESCENDANTS) {
      return false;
    }
    // Also reconcile legacy persisted trees that have not loaded another page.
    syncTablePartitionGroups(node);
    forgetLoadedChildrenIdsForSubtree(node);
    node.children = [];
    return true;
  }

  // Remote sidebar search temporarily replaces an object group's ordinary
  // children with a filtered projection. When search expanded a previously
  // collapsed group, discard that projection on clear instead of letting the
  // loaded marker make the next user expansion reuse incomplete children.
  function discardFilteredTreeNodeChildren(nodeId: string): boolean {
    if (!filteredObjectGroupChildrenIds.has(nodeId)) return false;
    const node = findNode(treeNodes.value, nodeId);
    if (!node) {
      filteredObjectGroupChildrenIds.delete(nodeId);
      return false;
    }
    clearLoadedChildrenCache(nodeId, { deletePersisted: false });
    treeNodeLoads.invalidatePrefix(nodeId);
    node.children = [];
    node.objectCount = undefined;
    node.isLoading = false;
    return true;
  }

  // Remote sidebar search is a temporary projection over an object group. When the
  // query is cleared, put the captured pre-search children back — including the
  // pages loaded through "load more" — instead of refetching page one. Returns
  // false when nothing was captured (the group was never loaded before the
  // search), so the caller can fall back to a normal load.
  function restoreFilteredObjectGroupChildren(node: TreeNode): boolean {
    const snapshot = filteredObjectGroupChildrenSnapshots.get(node.id);
    const liveNode = treeNodeInSidebarTree(node);
    if (!snapshot || !liveNode) {
      if (!liveNode) forgetFilteredObjectGroupChildren(node.id);
      return false;
    }
    setChildren(liveNode, snapshot.children);
    liveNode.objectCount = snapshot.objectCount;
    liveNode.isExpanded = true;
    forgetFilteredObjectGroupChildren(liveNode.id);
    return true;
  }

  function treeNodeInSidebarTree(node: TreeNode): TreeNode | null {
    return findNode(treeNodes.value, node.id);
  }

  function sidebarSearchDetailKey(node: TreeNode): string {
    return JSON.stringify([node.id, node.type, node.connectionId, node.database, node.schema, node.catalog]);
  }

  function retainSidebarSearchDetailTable(node: TreeNode) {
    if (!node.connectionId || !connectedIds.value.has(node.connectionId) || findSidebarActionTarget(treeNodes.value, node)) return;
    const key = sidebarSearchDetailKey(node);
    if (!sidebarSearchDetailTables.has(key)) sidebarSearchDetailTables.set(key, { ...node });
  }

  function resolveSidebarSearchDetailTable(node: TreeNode): TreeNode {
    if (!sidebarSearchDetailTables.size) return node;
    return sidebarSearchDetailTables.get(sidebarSearchDetailKey(node)) ?? node;
  }

  function findSidebarSearchDetailNode(node: TreeNode): TreeNode | null {
    if (!sidebarSearchDetailTables.size) return null;
    return findSidebarActionTarget([...sidebarSearchDetailTables.values()], node);
  }

  function clearSidebarSearchDetailTables() {
    for (const table of sidebarSearchDetailTables.values()) treeNodeLoads.cancelPrefix(table.id);
    sidebarSearchDetailTables.clear();
  }

  function findTableDetailNode(id: string, connectionId: string, database: string, schema?: string, catalog?: string): TreeNode | null {
    const liveNode = findNode(treeNodes.value, id);
    if (!sidebarSearchDetailTables.size) return liveNode;
    const matchesScope = (node: TreeNode) => node.connectionId === connectionId && node.database === database && node.schema === schema && node.catalog === catalog;
    if (liveNode && matchesScope(liveNode)) return liveNode;
    return findNode([...sidebarSearchDetailTables.values()], id, matchesScope) ?? liveNode;
  }

  function beginTreeNodeLoad(node: TreeNode): TreeNodeLoadHandle {
    const load = treeNodeLoads.begin(node);
    if (findSidebarSearchDetailNode(node) === node) sidebarSearchDetailLoads.set(load, node);
    return load;
  }

  function reclaimTreeNodeLoad(load: TreeNodeLoadHandle, node: TreeNode): TreeNodeLoadHandle {
    if (sidebarSearchDetailLoads.has(load)) return load;
    return load.reclaim(treeNodeInSidebarTree(node) ?? node);
  }

  function treeNodeForLoad(load: TreeNodeLoadHandle): TreeNode | null {
    const searchNode = sidebarSearchDetailLoads.get(load);
    if (searchNode) return findSidebarSearchDetailNode(searchNode) === searchNode ? searchNode : null;
    return findNode(treeNodes.value, load.nodeId);
  }

  function treeNodeLoadTarget(load: TreeNodeLoadHandle): TreeNode | null {
    return load.targetNode(
      () => treeNodeForLoad(load),
      (connectionId) => connectedIds.value.has(connectionId),
    ) as TreeNode | null;
  }

  function finishTreeNodeLoad(load: TreeNodeLoadHandle) {
    load.finish(() => treeNodeForLoad(load));
  }

  /** Apply to a related node only while this load handle is still current. */
  function treeNodeLoadRelatedTarget(load: TreeNodeLoadHandle, related: TreeNode): TreeNode | null {
    if (!load.isCurrent()) return null;
    const current = treeNodeInSidebarTree(related);
    if (!current) return null;
    if (current.connectionId && !connectedIds.value.has(current.connectionId)) return null;
    return current;
  }

  function clearLoadedChildrenCache(prefix: string, options?: { deletePersisted?: boolean; skipMetadataInvalidation?: boolean }) {
    for (const id of loadedTreeNodeChildrenIds.value) {
      if (id === prefix || id.startsWith(`${prefix}:`)) {
        loadedTreeNodeChildrenIds.value.delete(id);
      }
    }
    for (const id of confirmedEmptyTreeNodeIds.value) {
      if (id === prefix || id.startsWith(`${prefix}:`)) {
        confirmedEmptyTreeNodeIds.value.delete(id);
      }
    }
    for (const id of filteredObjectGroupChildrenIds) {
      if (id === prefix || id.startsWith(`${prefix}:`)) {
        filteredObjectGroupChildrenIds.delete(id);
      }
    }
    for (const id of filteredObjectGroupChildrenSnapshots.keys()) {
      if (id === prefix || id.startsWith(`${prefix}:`)) {
        filteredObjectGroupChildrenSnapshots.delete(id);
      }
    }
    if (!options?.skipMetadataInvalidation) invalidateMetadataCachesByTreePrefix(prefix);
    if (options?.deletePersisted === false) return;
    deletePersistedSchemaCachePrefix(prefix);
  }

  // Persisted tree caches are keyed by colon-joined node ids, so both the raw
  // id form and the fully-encoded legacy form must be invalidated. Failures are
  // swallowed on purpose: a dropped delete only leaves a stale cache entry that
  // the next save supersedes.
  function deletePersistedSchemaCachePrefix(prefix: string) {
    const rawPrefix = `${prefix}:`;
    const encodedPrefix = `${schemaCacheKey(prefix)}:`;
    if (rawPrefix === encodedPrefix) {
      api.deleteSchemaCachePrefix(rawPrefix).catch(() => undefined);
    } else {
      Promise.all([api.deleteSchemaCachePrefix(rawPrefix), api.deleteSchemaCachePrefix(encodedPrefix)]).catch(() => undefined);
    }
  }

  // Discarding sibling shells used to cost one prefix DELETE per node — on a
  // large schema a list replacement or a remote search fired a request storm
  // (issue #9779). Sibling ids all live under the parent's id prefix, so one
  // ancestor delete covers the whole batch; ids that do not follow the parent's
  // id path (encoded MQ/Nacos-style ids) keep per-node deletes, deduplicated to
  // the minimal set so nested or duplicate prefixes share a request. The widened
  // ancestor invalidation only drops caches that the next expand refetches — the
  // in-memory markers for the same discarded shells were already cleared above —
  // so nothing stale can survive, at worst one extra metadata fetch.
  function deletePersistedTreeCachesForDiscardedDescendants(ancestorId: string, discardedIds: string[]) {
    if (discardedIds.length === 0) return;
    const ancestorPrefix = `${ancestorId}:`;
    const prefixes = new Set<string>();
    let coveredByAncestor = false;
    for (const id of discardedIds) {
      if (id.startsWith(ancestorPrefix)) coveredByAncestor = true;
      else prefixes.add(id);
    }
    if (coveredByAncestor) prefixes.add(ancestorId);
    for (const prefix of prefixes) {
      // A prefix already covered by another prefix in the batch needs no request.
      let covered = false;
      for (const other of prefixes) {
        if (other !== prefix && prefix.startsWith(`${other}:`)) {
          covered = true;
          break;
        }
      }
      if (!covered) deletePersistedSchemaCachePrefix(prefix);
    }
  }

  function schemaCachePrefixForNode(node: TreeNode): string | null {
    return treeNodeSchemaCachePrefix(node);
  }

  async function clearPersistedTreeCacheForNode(node: TreeNode) {
    const prefix = schemaCachePrefixForNode(node);
    if (!prefix) return;
    await api.deleteSchemaCachePrefix(prefix).catch(() => undefined);
  }

  function findParentNode(nodes: TreeNode[], id: string, parent: TreeNode | null = null): TreeNode | null {
    for (const node of nodes) {
      if (node.id === id) return parent;
      if (node.children) {
        const found = findParentNode(node.children, id, node);
        if (found) return found;
      }
    }
    return null;
  }

  function toggleTreeNodePin(node: TreeNode) {
    const pinKey = treeNodePinKey(node);
    const wasPinned = isPinnedKeyPresent(node, pinnedTreeNodeIds.value);
    // Remove the legacy bare id as part of every toggle so old ambiguous pins
    // cannot continue matching objects in a different database. Newly pinned
    // nodes append to the persisted order, placing them last in their sibling
    // pin section until the user explicitly reorders them.
    const next = pinnedTreeNodeOrder.value.filter((id) => !pinnedTreeNodeOrderKeyMatchesNode(id, node));
    if (!wasPinned) next.push(pinKey);
    setPinnedTreeNodeOrder(next);
    persistPinnedTreeNodeIds();

    // Pinning is infrequent; synchronizing the loaded tree here also clears any
    // stale flags created by legacy unscoped ids without rebuilding metadata.
    syncPinnedTreeState(treeNodes.value);
  }

  function unpinSidebarObject(key: string) {
    if (!pinnedTreeNodeIds.value.has(key)) return;
    setPinnedTreeNodeOrder(pinnedTreeNodeOrder.value.filter((item) => item !== key));
    syncPinnedTreeState(treeNodes.value);
    persistPinnedTreeNodeIds();
  }

  function findPinnedTreeNodeLocation(nodes: TreeNode[], pinKey: string): { node: TreeNode; siblings: TreeNode[] } | null {
    for (const node of nodes) {
      if (treeNodePinKey(node) === pinKey) return { node, siblings: nodes };
      if (node.children) {
        const found = findPinnedTreeNodeLocation(node.children, pinKey);
        if (found) return found;
      }
      if (node.hiddenChildren) {
        const found = findPinnedTreeNodeLocation(node.hiddenChildren, pinKey);
        if (found) return found;
      }
    }
    return null;
  }

  function collectPinnedTreeNodeReorderTargets(draggedKey: string): Set<string> {
    const dragged = findPinnedTreeNodeLocation(treeNodes.value, draggedKey);
    if (!dragged || dragged.node.type === "oracle-db-links" || !isTreeNodePinned(dragged.node) || isFixedPriorityTreeNode(dragged.node)) return new Set();

    const targets = new Set<string>();
    for (const sibling of dragged.siblings) {
      const siblingKey = treeNodePinKey(sibling);
      if (siblingKey === draggedKey || sibling.type === "oracle-db-links" || !isTreeNodePinned(sibling) || isFixedPriorityTreeNode(sibling)) continue;
      targets.add(siblingKey);
    }
    return targets;
  }

  const activePinnedTreeNodeReorderTargets = computed(() => {
    const draggedKey = activePinnedTreeNodeReorderKey.value;
    return draggedKey ? collectPinnedTreeNodeReorderTargets(draggedKey) : new Set<string>();
  });

  function beginPinnedTreeNodeReorder(draggedKey: string) {
    activePinnedTreeNodeReorderKey.value = draggedKey || null;
  }

  function endPinnedTreeNodeReorder() {
    activePinnedTreeNodeReorderKey.value = null;
  }

  function isPinnedTreeNodeReorderTarget(targetKey: string): boolean {
    return !!targetKey && targetKey !== activePinnedTreeNodeReorderKey.value && activePinnedTreeNodeReorderTargets.value.has(targetKey);
  }

  function canReorderPinnedTreeNodes(draggedKey: string, targetKey: string): boolean {
    if (!draggedKey || !targetKey || draggedKey === targetKey) return false;
    if (activePinnedTreeNodeReorderKey.value === draggedKey) return activePinnedTreeNodeReorderTargets.value.has(targetKey);
    return collectPinnedTreeNodeReorderTargets(draggedKey).has(targetKey);
  }

  function reorderPinnedTreeNodes(draggedKey: string, targetKey: string, position: DropPosition): boolean {
    if (position === "inside" || !canReorderPinnedTreeNodes(draggedKey, targetKey)) return false;
    const next = reorderPinnedTreeNodeOrder(pinnedTreeNodeOrder.value, draggedKey, targetKey, position);
    const pinOrderChanged = next.length !== pinnedTreeNodeOrder.value.length || next.some((key, index) => key !== pinnedTreeNodeOrder.value[index]);
    const source = findPinnedTreeNodeLocation(treeNodes.value, draggedKey);
    const target = findPinnedTreeNodeLocation(treeNodes.value, targetKey);
    let layoutChanged = false;
    // Ordinary row dragging can change the visible layout without changing pin
    // order. Evaluate both independently before deciding this drop is a no-op.
    if (source && target && hasExplicitTreeLayoutOrder(source.siblings)) {
      const scope = resolveDatabaseVGroupScope(treeNodes.value, source.node, tableVGroupLayouts.value);
      const scopeKey = scope ? tableVGroupScopeKey(scope) : null;
      const layout = scopeKey ? tableVGroupLayouts.value[scopeKey] : undefined;
      const container = scope ? findTableVGroupContainerNode(treeNodes.value, scope) : null;
      if (scope && scopeKey && layout && container?.children) {
        const nextLayout = moveDatabaseVGroupMember(layout, source.node, { target: target.node, position }, container.children);
        layoutChanged = JSON.stringify(nextLayout) !== JSON.stringify(layout);
        if (layoutChanged) updateTableVGroupLayout(scope, scopeKey, nextLayout);
      }
    }
    if (!pinOrderChanged && !layoutChanged) return false;
    if (pinOrderChanged) setPinnedTreeNodeOrder(next);
    syncPinnedTreeState(treeNodes.value);
    if (pinOrderChanged) persistPinnedTreeNodeIds();
    return true;
  }

  async function addConnection(config: ConnectionConfig, targetGroupId?: string | null) {
    const normalized = normalizeConnection(config);
    sidebarTableSearchIndexDeletedConnections.delete(normalized.id);
    if (normalized.save_password === false) normalized.password = "";
    return runConnectionConfigWrite(normalized.id, async () => {
      const isNewConnection = !connections.value.some((c) => c.id === normalized.id);
      // 新建同名同类型连接时回填「记住的数据库」，让删除连接后重建的流程少一步手选。
      if (isNewConnection && !normalized.database?.trim()) {
        const remembered = settingsStore.rememberedDatabaseForConnection(normalized.name, normalized.db_type);
        if (remembered) normalized.database = remembered;
      }
      await persistTimeoutInheritance(normalized.id, {
        connect: normalized.connect_timeout_inherit === true,
        query: normalized.query_timeout_inherit === true,
        write: normalized.write_timeout_inherit === true,
        idleDisconnect: normalized.idle_disconnect_inherit === true,
        keepalive: normalized.keepalive_interval_inherit === true,
      });
      if (!connections.value.some((connection) => connection.id === normalized.id)) {
        const groupId = targetGroupId !== undefined ? targetGroupId : newConnectionGroupId.value;
        // Bump before the assignment: the persist below awaits, and a poll that read
        // the pre-add connection list must not reconcile the new entry away.
        sidebarLayoutRevision += 1;
        sidebarLayout.value = appendConnectionToLayout(sidebarLayout.value, normalized.id, groupId);
      }
      await persistConnections([normalized]);
      ephemeralConnectionIds.delete(normalized.id);
      connections.value = connections.value.some((connection) => connection.id === normalized.id) ? connections.value.map((connection) => (connection.id === normalized.id ? normalized : connection)) : [...connections.value, normalized];
      syncTimeoutInheritanceBackup();
      rebuildTreeNodes();
      persistSidebarLayoutDebounced();
      stopCreatingConnectionInGroup();
      // 删除连接时保留下来的 SQL 页签按连接名重新绑定到新连接上（含数据库回填）。
      if (isNewConnection) {
        const { useQueryStore } = await import("@/stores/queryStore");
        const queryStore = useQueryStore();
        if (queryStore.rebindDetachedTabs(normalized.name, normalized.id, normalized.database) > 0) {
          await queryStore.flushPendingPersist().catch(() => undefined);
        }
      }
    });
  }

  function copyConnectionsToTreeClipboard(connectionIds: Iterable<string>): number {
    const seen = new Set<string>();
    const entries: TreeClipboardConnectionEntry[] = [];
    for (const connectionId of connectionIds) {
      if (seen.has(connectionId)) continue;
      seen.add(connectionId);
      const config = getConfig(connectionId);
      if (!config) continue;
      entries.push({
        config: { ...config },
        sourceGroupId: findConnectionLocation(sidebarLayout.value, connectionId)?.groupId ?? null,
      });
    }
    if (!entries.length) return 0;
    treeClipboard.value = { kind: "connection-copy", connections: entries };
    return entries.length;
  }

  async function pasteConnectionClipboard(targetGroupId?: string | null): Promise<number> {
    const clipboard = treeClipboard.value;
    if (clipboard?.kind !== "connection-copy" || clipboard.connections.length === 0) return 0;

    let pastedCount = 0;
    for (const entry of clipboard.connections) {
      await addConnection(
        {
          ...withoutSshLocalPorts(entry.config),
          id: uuid(),
          name: `${entry.config.name} (Copy)`,
        },
        targetGroupId === undefined ? entry.sourceGroupId : targetGroupId,
      );
      pastedCount += 1;
    }
    return pastedCount;
  }

  function completionCacheRevision(connectionId?: string, database?: string): number {
    if (!connectionId) return 0;
    const connectionRevision = completionCacheRevisions.value[connectionId] ?? 0;
    if (database == null) return connectionRevision;
    return connectionRevision + (completionCacheRevisions.value[`${connectionId}:${database}`] ?? 0);
  }

  function bumpCompletionCacheRevision(connectionId: string, database?: string) {
    editorCompletionCaches.invalidate(connectionId, database);
    const key = database == null ? connectionId : `${connectionId}:${database}`;
    completionCacheRevisions.value[key] = (completionCacheRevisions.value[key] ?? 0) + 1;
  }

  function schemaChoiceRevision(connectionId: string, database?: string): number {
    const connectionRevision = schemaChoiceRevisions.value[connectionId] ?? 0;
    const databaseRevision = database === undefined ? 0 : (schemaChoiceRevisions.value[`${connectionId}:${database}`] ?? 0);
    return connectionRevision + databaseRevision + completionCacheRevision(connectionId, database);
  }

  function invalidateCompletionSchemaChoices(connectionId: string, database?: string, options?: { keepVisibleOptions: boolean }) {
    const key = database === undefined ? connectionId : `${connectionId}:${database}`;
    schemaChoiceRevisions.value[key] = (schemaChoiceRevisions.value[key] ?? 0) + 1;
    metadataListPageCache.invalidate({ kind: "database-schema-infos", connectionId, database });
    if (options?.keepVisibleOptions) supersedeSchemaOptionsRequests(connectionId, database);
    else invalidateSchemaOptionsCache(connectionId, database);
    if (database !== undefined) delete schemaListCache.value[`${connectionId}:${database}`];
    else {
      for (const key of Object.keys(schemaListCache.value)) {
        if (key.startsWith(`${connectionId}:`)) delete schemaListCache.value[key];
      }
    }
  }

  function invalidateCompletionCache(connectionId: string, database?: string) {
    bumpCompletionCacheRevision(connectionId, database);
    invalidateMetadataCaches({ connectionId, database });
    if (database == null) delete completionDatabasesCache.value[connectionId];
    // The editor's schema picker caches the same names the completion schema list
    // does, so the two must drop together: every caller of this function is a
    // metadata freshness boundary (disconnect, edit, visible-database change,
    // refresh), and leaving the picker holding the old set is exactly #14582.
    invalidateSchemaOptionsCache(connectionId, database);
    const cachePrefix = database == null ? `${connectionId}:` : `${connectionId}:${database}:`;
    const exactCacheKey = database == null ? null : `${connectionId}:${database}`;
    for (const key of Object.keys(completionTablesCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete completionTablesCache.value[key];
    }
    for (const key of Object.keys(completionObjectsCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete completionObjectsCache.value[key];
    }
    for (const key of Object.keys(completionColumnsCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete completionColumnsCache.value[key];
    }
    for (const key of Object.keys(completionForeignKeysCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete completionForeignKeysCache.value[key];
    }
    for (const key of Object.keys(schemaListCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete schemaListCache.value[key];
    }
    for (const key of Object.keys(sqlServerCompletionContextCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete sqlServerCompletionContextCache.value[key];
    }
    for (const key of Object.keys(elasticsearchCompletionIndicesCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete elasticsearchCompletionIndicesCache.value[key];
    }
    for (const key of Object.keys(elasticsearchCompletionFieldsCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete elasticsearchCompletionFieldsCache.value[key];
    }
    for (const key of Object.keys(redisCompletionKeysCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete redisCompletionKeysCache.value[key];
    }
    if (database == null) {
      delete redisCommandDocsCache.value[connectionId];
      redisCommandDocsCacheGeneration.set(connectionId, (redisCommandDocsCacheGeneration.get(connectionId) ?? 0) + 1);
    }
    for (const key of Object.keys(mongoCompletionCollectionsCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete mongoCompletionCollectionsCache.value[key];
    }
    for (const key of Object.keys(mongoCompletionFieldsCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete mongoCompletionFieldsCache.value[key];
    }
    for (const key of Object.keys(mongoCompletionIndexesCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete mongoCompletionIndexesCache.value[key];
    }
    for (const key of Object.keys(soqlCompletionObjectsCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete soqlCompletionObjectsCache.value[key];
    }
    for (const key of Object.keys(soqlCompletionFieldsCache.value)) {
      if (key === exactCacheKey || key.startsWith(cachePrefix)) delete soqlCompletionFieldsCache.value[key];
    }
    for (const key of completionTableIndex.keys()) {
      if (key.startsWith(cachePrefix)) completionTableIndex.delete(key);
    }
    for (const key of dorisCompletionTableLists.keys()) {
      if (key.startsWith(cachePrefix)) dorisCompletionTableLists.delete(key);
    }
    for (const key of completionObjectIndex.keys()) {
      if (key.startsWith(cachePrefix)) completionObjectIndex.delete(key);
    }
    for (const key of completionColumnIndex.keys()) {
      if (key.startsWith(cachePrefix)) completionColumnIndex.delete(key);
    }
    for (const key of completionColumnPrefixIndex.keys()) {
      if (key.startsWith(cachePrefix)) completionColumnPrefixIndex.delete(key);
    }
    for (const key of completionForeignKeyIndex.keys()) {
      if (key.startsWith(cachePrefix)) completionForeignKeyIndex.delete(key);
    }
    for (const key of completionInFlight.keys()) {
      if (key.startsWith(cachePrefix)) completionInFlight.delete(key);
    }
  }

  async function deleteSchemaCachePrefixBestEffort(prefix: string): Promise<void> {
    try {
      const method = (api as unknown as Record<string, unknown>).deleteSchemaCachePrefix;
      if (typeof method === "function") await (method as (cachePrefix: string) => Promise<void>)(prefix);
    } catch {
      // Cache cleanup is best effort; the connection has already been removed.
    }
  }

  async function finalizeRemovedConnectionCaches(connectionIds: ReadonlySet<string>): Promise<void> {
    for (const connectionId of connectionIds) {
      sidebarTableSearchIndexDeletedConnections.add(connectionId);
      invalidateQuickOpenMetadataCache(connectionId);
    }
    await Promise.all(
      [...connectionIds].map(async (connectionId) => {
        try {
          await invalidateSidebarTableSearchIndexesForConnection(connectionId);
        } catch {
          // Cache cleanup is best effort; the connection has already been removed.
        }
        await deleteSchemaCachePrefixBestEffort(quickOpenMetadataCacheKey(connectionId));
      }),
    );
  }

  async function removeConnections(ids: Iterable<string>) {
    const connectionIds = [...new Set(ids)];
    await runConnectionConfigWrites(connectionIds, () => removeConnectionsInQueue(connectionIds));
  }

  async function removeConnectionsInQueue(ids: Iterable<string>) {
    const connectionIds = [...new Set(ids)].filter((id) => connections.value.some((c) => c.id === id));
    if (!connectionIds.length) return;

    const removedIds = new Set(connectionIds);
    const oneTimeIds = connectionIds.filter((id) => getConfig(id)?.one_time === true);
    // 连接配置在 applyConnectionRemoval 后就读不到了，先抓取快照供删除策略使用。
    const removedConfigs = connectionIds.map((id) => getConfig(id)).filter((config): config is ConnectionConfig => !!config);
    const nextConnections = connections.value.filter((c) => !removedIds.has(c.id));
    let nextLayout = sidebarLayout.value;
    for (const id of removedIds) nextLayout = removeConnectionFromSidebarLayout(nextLayout, id);
    const applyDeletion = (layout: SidebarLayout) => [...removedIds].reduce((current, id) => removeConnectionFromSidebarLayout(current, id), layout);
    await persistConnectionDeletion(nextConnections, applyDeletion);
    await finalizeRemovedConnectionCaches(removedIds);
    // Re-apply against the live layout: an edit that landed while the write was in
    // flight must survive, and removing connections is a pure transform of the tree.
    applyConnectionRemoval(removedIds, applyDeletion(sidebarLayout.value));
    // 连接已不存在，"用户已关闭"标记没有意义，留着只会泄漏失效 id。
    for (const id of removedIds) clearConnectionClosedByUser(id);
    purgeTableVGroupsForConnections(removedIds);
    // 删除已经落盘完成；页签处理失败只告警，不能让已成功的删除以异常收场。
    try {
      await applyDeletedConnectionTabHandling(removedConfigs);
    } catch (error) {
      console.warn("[DBX][connection:delete:tab-handling-failed]", { connectionIds: [...removedIds], error });
    }
    await cleanupRemovedOneTimeConnections(oneTimeIds);
  }

  /** 删除连接后同步清理其名下的表分组布局（本地内存 + dbx.db 行）。 */
  function purgeTableVGroupsForConnections(removedIds: ReadonlySet<string>) {
    const nextLayouts = { ...tableVGroupLayouts.value };
    let removed = false;
    for (const id of removedIds) {
      const prefix = `${id}\u0000`;
      for (const key of Object.keys(nextLayouts)) {
        if (key.startsWith(prefix)) {
          delete nextLayouts[key];
          removed = true;
        }
      }
    }
    if (removed) tableVGroupLayouts.value = nextLayouts;
    for (const id of removedIds) void api.deleteTableVGroupsForConnection(id).catch(() => {});
  }
  function applyConnectionRemoval(removedIds: ReadonlySet<string>, nextLayout: SidebarLayout) {
    connections.value = connections.value.filter((connection) => !removedIds.has(connection.id));
    syncTimeoutInheritanceBackup();
    let nextPinnedOrder = pinnedTreeNodeOrder.value;
    for (const id of removedIds) {
      const prefix = `${id}:`;
      nextPinnedOrder = nextPinnedOrder.filter((pinId) => pinId !== id && !pinId.startsWith(prefix));
    }
    setPinnedTreeNodeOrder(nextPinnedOrder);
    persistPinnedTreeNodeIds();
    removeSidebarTableNameFiltersForConnections(removedIds);
    for (const id of removedIds) {
      ephemeralConnectionIds.delete(id);
      clearConnectionError(id);
      connectionErrorRevisions.delete(id);
      reusableTreeCacheRevisions.delete(id);
      const cachePrefix = `${schemaCacheKey(id)}:`;
      for (const key of reusableTreeCacheSavedRevisions.keys()) {
        if (key.startsWith(cachePrefix)) reusableTreeCacheSavedRevisions.delete(key);
      }
      // Pending writes retain their queue until settlement. Their configuration
      // guard rejects the removed connection and retires the queue in finally.
      clearEtcdAccessCapabilities(id);
      connectedIds.value.delete(id);
      clearSidebarStorageCaches(id);
      clearPrimaryVisibleObjectNames(id);
      clearConnectionIdentifierQuote(id);
      clearConnectionHealthCheck(id);
    }
    sidebarLayout.value = nextLayout;
    rebuildTreeNodes();
    if (activeConnectionId.value && removedIds.has(activeConnectionId.value)) {
      activeConnectionId.value = null;
    }
    selectedTreeNodeIds.value = selectedTreeNodeIds.value.filter((id) => !removedIds.has(id));
    if (selectedTreeNodeId.value && removedIds.has(selectedTreeNodeId.value)) selectedTreeNodeId.value = null;
    if (treeSelectionAnchorId.value && removedIds.has(treeSelectionAnchorId.value)) treeSelectionAnchorId.value = null;
    for (const id of removedIds) {
      invalidateCompletionCache(id);
      void invalidateObjectDdlCache({ connectionId: id });
      clearLoadedChildrenCache(id);
      void deleteTabResultSnapshotsForOwner(id);
    }
  }

  async function removeConnection(id: string) {
    await removeConnections([id]);
  }

  const connectionConfigWrites = new Map<string, Promise<void>>();
  function runConnectionConfigWrite<T>(connectionId: string, write: () => Promise<T>): Promise<T> {
    const pending = (connectionConfigWrites.get(connectionId) ?? Promise.resolve()).then(write);
    const settled = pending.then(
      () => undefined,
      () => undefined,
    );
    connectionConfigWrites.set(connectionId, settled);
    void settled.then(() => {
      if (connectionConfigWrites.get(connectionId) === settled) connectionConfigWrites.delete(connectionId);
    });
    return pending;
  }

  function runConnectionConfigWrites<T>(connectionIds: Iterable<string>, write: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(connectionIds)].sort();
    const acquire = (index: number): Promise<T> => (index === ordered.length ? write() : runConnectionConfigWrite(ordered[index]!, () => acquire(index + 1)));
    return acquire(0);
  }

  async function updateConnection(
    config: ConnectionConfig,
    options?: { preserveNavigationVisibility?: readonly ("show_system_schemas" | "visible_schemas" | "schema_visibility" | "visible_databases" | "visible_database_patterns")[]; updatedVisibleSchemaKeys?: readonly string[]; expectedFingerprint?: string; patch?: Partial<ConnectionConfig> },
  ) {
    config = normalizeConnection(config);
    if (config.save_password === false) config.password = "";
    let reloadChildren = false;
    const committed = await runConnectionConfigWrite(config.id, async () => {
      const idx = connections.value.findIndex((c) => c.id === config.id);
      if (idx < 0) return;
      const previousFingerprint = connectionConfigFingerprint(connections.value[idx]);
      if (options?.expectedFingerprint !== undefined && options.expectedFingerprint !== previousFingerprint) throw new Error(SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE);
      const previousConfig = normalizeConnection(connections.value[idx]);
      if (options?.patch) config = { ...previousConfig, ...options.patch };
      for (const field of options?.preserveNavigationVisibility ?? []) Object.assign(config, { [field]: previousConfig[field] });
      if (options?.updatedVisibleSchemaKeys) {
        const schemas = new Map(Object.entries(previousConfig.visible_schemas ?? {}));
        const databases = new Map(Object.entries(previousConfig.schema_visibility?.databases ?? {}));
        for (const database of options.updatedVisibleSchemaKeys) {
          const names = config.visible_schemas && Object.prototype.hasOwnProperty.call(config.visible_schemas, database) ? config.visible_schemas[database] : undefined;
          if (names !== undefined) schemas.set(database, [...names]);
          else schemas.delete(database);
          const overrides = config.schema_visibility && Object.prototype.hasOwnProperty.call(config.schema_visibility.databases, database) ? config.schema_visibility.databases[database] : undefined;
          if (overrides !== undefined) databases.set(database, { ...overrides });
          else databases.delete(database);
        }
        config.visible_schemas = schemas.size ? Object.fromEntries(schemas) : undefined;
        if (previousConfig.schema_visibility || config.schema_visibility) config.schema_visibility = { migrate_legacy: previousConfig.schema_visibility?.migrate_legacy ?? config.schema_visibility?.migrate_legacy ?? true, databases: Object.fromEntries(databases) };
      }
      const keepsSavedJdbcTarget = previousConfig.db_type === "jdbc" && config.db_type === "jdbc" && previousConfig.driver_profile === config.driver_profile && previousConfig.connection_string === config.connection_string && isSavedCredential(config.connection_string);
      // Edit forms do not own server-derived hints. Retain the previous hint only
      // while its protected URL still refers to the same saved JDBC target.
      config = {
        ...config,
        jdbc_dialect: keepsSavedJdbcTarget ? previousConfig.jdbc_dialect : undefined,
        postgres_schema_rename_proof: config.connection_string === previousConfig.connection_string ? previousConfig.postgres_schema_rename_proof : undefined,
      };
      if (previousConfig.db_type === "mqtt" && config.db_type === "mqtt") {
        const previousExternal = previousConfig.external_config && typeof previousConfig.external_config === "object" && !Array.isArray(previousConfig.external_config) ? (previousConfig.external_config as Record<string, unknown>) : null;
        const nextExternal = config.external_config && typeof config.external_config === "object" && !Array.isArray(config.external_config) ? (config.external_config as Record<string, unknown>) : null;
        if (previousExternal && nextExternal && Array.isArray(previousExternal.savedTopics)) {
          config = {
            ...config,
            external_config: {
              ...nextExternal,
              savedTopics: previousExternal.savedTopics,
            },
          };
        }
      }
      if (mysqlDataCharsetChanged(previousConfig, config)) {
        const { useQueryStore } = await import("@/stores/queryStore");
        if (mysqlDataCharsetChangeBlocked(useQueryStore().tabs, config.id)) throw new Error(i18n.global.t("connection.mysqlDataCharsetCloseTabs"));
        // Retire the old decoding session before publishing a potentially writable
        // config. Preserve SQL drafts and do not silently discard grid edits.
        await disconnect(config.id, { skipTabHandling: true, markClosedByUser: false });
        if (mysqlDataCharsetChangeBlocked(useQueryStore().tabs, config.id)) throw new Error(i18n.global.t("connection.mysqlDataCharsetCloseTabs"));
      }
      const previousDatabase = previousConfig.database ?? "";
      const runtimeConfigChanged = connectionConfigFingerprint(previousConfig) !== connectionConfigFingerprint(config);
      const shouldReconnectPlugin = runtimeConfigChanged && previousConfig.db_type === "plugin" && config.db_type === "plugin" && connectedIds.value.has(config.id);
      await persistTimeoutInheritance(config.id, {
        connect: config.connect_timeout_inherit === true,
        query: config.query_timeout_inherit === true,
        write: config.write_timeout_inherit === true,
        idleDisconnect: config.idle_disconnect_inherit === true,
        keepalive: config.keepalive_interval_inherit === true,
      });
      await persistConnections([config]);
      const current = getConfig(config.id);
      if (!current || connectionConfigFingerprint(current) !== previousFingerprint) throw new Error(SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE);
      connections.value = connections.value.map((connection) => (connection.id === config.id ? config : connection));
      if (options?.updatedVisibleSchemaKeys?.length) {
        if (connectionUsesVisibleSchemaFilter(config)) invalidateCompletionSchemaChoices(config.id);
        else for (const database of options.updatedVisibleSchemaKeys) invalidateCompletionSchemaChoices(config.id, database);
      } else if (JSON.stringify(previousConfig.schema_visibility) !== JSON.stringify(config.schema_visibility)) invalidateCompletionSchemaChoices(config.id);
      if (JSON.stringify(previousConfig.visible_databases) !== JSON.stringify(config.visible_databases) || JSON.stringify(previousConfig.visible_database_patterns) !== JSON.stringify(config.visible_database_patterns)) delete completionDatabasesCache.value[config.id];
      syncTimeoutInheritanceBackup();
      rebuildTreeNodes();
      if (!runtimeConfigChanged) return config;
      clearEtcdAccessCapabilities(config.id);
      // Tabs opened before this edit keep whatever database they were created
      // with (queryStore snapshots it onto the tab); re-point the ones still on
      // the old default so their query executor stops running against it (#7905).
      const { useQueryStore } = await import("@/stores/queryStore");
      useQueryStore().syncTabsDatabaseForConnectionEdit(config.id, previousDatabase, config.database ?? "");
      clearPrimaryVisibleObjectNames(config.id);
      connectedIds.value.delete(config.id);
      // 编辑连接会在保存后重新连上，不是"用户关闭"，标记不该留下。
      clearConnectionClosedByUser(config.id);
      clearSidebarStorageCaches(config.id);
      clearConnectionIdentifierQuote(config.id);
      clearConnectionHealthCheck(config.id);
      invalidateCompletionCache(config.id);
      void invalidateObjectDdlCache({ connectionId: config.id });
      await invalidateSidebarTableSearchIndexesForConnection(config.id);
      clearLoadedChildrenCache(config.id);
      const node = findConnectionNode(config.id);
      reloadChildren = node?.isExpanded === true;
      if (shouldReconnectPlugin) await reconnectPluginConnectionAfterConfigUpdate(config);
      return config;
    });
    // A reload can prompt to remember a password, which writes through this queue.
    if (reloadChildren) await reloadConnectionDatabaseChildren(config.id);
    return committed;
  }

  function syncMqttSavedTopics(connectionId: string, topics: MqttSavedTopic[]) {
    const index = connections.value.findIndex((connection) => connection.id === connectionId);
    if (index < 0) return;
    const current = connections.value[index];
    if (current.db_type !== "mqtt") return;
    const currentExternal = current.external_config && typeof current.external_config === "object" && !Array.isArray(current.external_config) ? (current.external_config as Record<string, unknown>) : {};
    const normalizedTopics: MqttSavedTopic[] = topics.map((topic) => ({
      topic: topic.topic,
      alias: topic.alias ?? "",
      qos: topic.qos,
      noLocal: topic.noLocal === true,
      enabled: topic.enabled !== false,
    }));
    if (JSON.stringify(currentExternal.savedTopics ?? []) === JSON.stringify(normalizedTopics)) return;
    const nextConnections = [...connections.value];
    nextConnections[index] = {
      ...current,
      external_config: {
        ...currentExternal,
        savedTopics: normalizedTopics,
      },
    };
    connections.value = nextConnections;
  }

  async function updateRedisKeyGrouping(connectionId: string, grouping: import("@/lib/redis/redisKeyGrouping").RedisKeyGrouping) {
    const { validateRedisKeyGrouping } = await import("@/lib/redis/redisKeyGrouping");
    const validated = validateRedisKeyGrouping(grouping);
    return runConnectionConfigWrite(connectionId, async () => {
      const current = getConfig(connectionId);
      if (!current) throw new Error("Connection not found");
      await persistConnections([{ ...current, redis_key_grouping: validated }]);
      // Presentation-only preferences must not invalidate a live connection.
      connections.value = connections.value.map((connection) => (connection.id === connectionId ? { ...connection, redis_key_grouping: validated } : connection));
    });
  }

  async function renameConnection(connectionId: string, name: string): Promise<boolean> {
    const trimmed = name.trim();
    if (!trimmed) return false;
    return runConnectionConfigWrite(connectionId, async () => {
      const current = getConfig(connectionId);
      if (!current || current.name === trimmed) return false;
      await persistConnections([{ ...current, name: trimmed }]);
      connections.value = connections.value.map((connection) => (connection.id === connectionId ? { ...connection, name: trimmed } : connection));
      rebuildTreeNodes();
      return true;
    });
  }

  async function updateConnectionDatabaseInfo(connectionId: string, databaseInfo: DatabaseConnectionInfo, expectedConfigFingerprint?: string, isCurrent?: () => boolean): Promise<void> {
    if (isCurrent && !isCurrent()) return;
    const normalized = normalizeDatabaseConnectionInfo(databaseInfo);
    if (!normalized) return;
    const current = connections.value.find((connection) => connection.id === connectionId);
    if (!current) return;
    if (expectedConfigFingerprint && connectionConfigFingerprint(current) !== expectedConfigFingerprint) return;
    if (JSON.stringify(current.database_info) === JSON.stringify(normalized)) return;
    const tableListSourceChanged = mysqlTableListSourceChanged(current, normalized);
    const serverVersionChanged = mysqlServerVersionChanged(current, normalized);
    const jobEngine = nativeJobAdminEngine(current);

    await api.saveConnectionDatabaseInfo(connectionId, normalized);
    if (isCurrent && !isCurrent()) return;
    const index = connections.value.findIndex((connection) => connection.id === connectionId);
    if (index < 0) return;
    if (expectedConfigFingerprint && connectionConfigFingerprint(connections.value[index]) !== expectedConfigFingerprint) return;
    const nextConnections = [...connections.value];
    nextConnections[index] = { ...nextConnections[index], database_info: normalized };
    connections.value = nextConnections;
    const nextJobEngine = nativeJobAdminEngine(nextConnections[index]);
    const jobNodeKind = (engine: typeof jobEngine) => (engine === "dameng" ? "dameng" : engine ? "native" : "none");
    if (jobNodeKind(jobEngine) !== jobNodeKind(nextJobEngine)) {
      const connectionNode = findConnectionNode(connectionId);
      if (connectionNode) connectionNode.children = withConnectionUtilityNodes(connectionId, connectionNode.children ?? [], connectionNode);
    }
    if (tableListSourceChanged || serverVersionChanged) {
      // ShardingSphere switches table enumeration from information_schema to SHOW FULL TABLES,
      // and a server version change means a different server answers now. Either way,
      // discard metadata that may have loaded before background version detection completed.
      bumpTableListSourceRevision(connectionId);
      treeNodeLoads.cancelPrefix(connectionId);
      invalidateCompletionCache(connectionId);
      void invalidateSidebarTableSearchIndexesForConnection(connectionId);
      const connectionNode = findConnectionNode(connectionId);
      if (connectionNode?.isExpanded && connectedIds.value.has(connectionId)) {
        void refreshTreeNode(connectionNode).catch((error) => {
          console.debug("[DBX][connection-info:table-metadata-refresh-failed]", { connectionId, error });
        });
      } else {
        clearLoadedChildrenCache(connectionId);
      }
    }
    // Other database info is reactive connection metadata, not tree structure. Keep
    // navigator node identities stable so an in-flight first expansion can apply
    // its loaded children after this background refresh completes. (A MySQL server
    // version change is the exception: it is handled above, because the database
    // list itself belongs to the server that reported the old version.)
  }

  async function refreshConnectedDatabaseInfo(connectionId: string, config: ConnectionConfig, expectedConfigFingerprint: string, isCurrent: () => boolean): Promise<void> {
    if (!isCurrent()) return;
    const current = getConfig(connectionId);
    if (!current || connectionConfigFingerprint(current) !== expectedConfigFingerprint) return;
    if (config.db_type === "kingbase" && current.database_info) {
      current.database_info = { ...current.database_info, compatibilityMode: undefined };
    }
    try {
      const detected = await api.connectionDatabaseInfo(connectionId);
      if (!isCurrent()) return;
      const normalized = normalizeDatabaseConnectionInfo(detected, configuredDatabaseProductName(config), config.database);
      if (normalized) await updateConnectionDatabaseInfo(connectionId, normalized, expectedConfigFingerprint, isCurrent);
    } catch {
      // Database metadata is optional and must not turn a successful connection into a failure.
    }
  }

  function applyOracleConnectMode(connectionId: string, mode: ConnectionConfig["oracle_connection_type"], fingerprint: string) {
    if (!mode || mode === "tns") return fingerprint;
    const current = getConfig(connectionId);
    if (!current || current.db_type !== "oracle" || mode === current.oracle_connection_type) return fingerprint;
    if (connectionConfigFingerprint(current) !== fingerprint) return fingerprint;
    const updated = { ...current, oracle_connection_type: mode };
    connections.value = connections.value.map((item) => (item.id === connectionId ? updated : item));
    return connectionConfigFingerprint(updated);
  }

  async function syncMongoLegacyDriverFallback(connectionId: string, previousConfig: ConnectionConfig) {
    if (previousConfig.db_type !== "mongodb" || isMongoLegacyDriverProfile(previousConfig.driver_profile)) {
      return;
    }

    const expectedConfigFingerprint = connectionConfigFingerprint(previousConfig);
    const current = connections.value.find((connection) => connection.id === connectionId);
    if (!current || connectionConfigFingerprint(current) !== expectedConfigFingerprint) return;

    const savedConnections = await api.loadConnections().catch(() => null);
    const savedConfig = savedConnections?.map((connection) => normalizeConnection(connection)).find((connection) => connection.id === connectionId && connection.driver_profile === MONGO_LEGACY_DRIVER_PROFILE);
    if (!savedConfig) return;

    const savedOriginalIdentity = {
      ...savedConfig,
      driver_profile: previousConfig.driver_profile,
      driver_label: previousConfig.driver_label,
    };
    if (connectionConfigFingerprint(savedOriginalIdentity) !== expectedConfigFingerprint) return;

    const idx = connections.value.findIndex((connection) => connection.id === connectionId);
    if (idx < 0 || connectionConfigFingerprint(connections.value[idx]) !== expectedConfigFingerprint) return;
    const nextConnections = [...connections.value];
    nextConnections[idx] = {
      ...nextConnections[idx],
      driver_profile: MONGO_LEGACY_DRIVER_PROFILE,
      driver_label: savedConfig.driver_label || MONGO_LEGACY_DRIVER_LABEL,
    };
    connections.value = nextConnections;
    rebuildTreeNodes();
  }

  async function ensureSqlServerLegacyCompatibilityComponentInstalled(config: ConnectionConfig) {
    if (!requiresSqlServerLegacyCompatibilityComponent(config)) return;
    if (sqlServerUsesWindowsAuthentication(config)) throw new Error(i18n.global.t("connection.sqlServerWindowsAuthNativeOnly"));
    if (await api.isAgentInstalled(SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_KEY)) return;
    await api.installAgent(SQLSERVER_LEGACY_COMPATIBILITY_DRIVER_KEY);
    notifyComponentUpdatesChanged();
  }

  async function setDefaultDatabase(connectionId: string, database: string) {
    const config = getConfig(connectionId);
    if (config?.db_type === "cloudflare-d1") return;
    if (!config || config.database === database) return;
    await updateConnection(config, { patch: { database } });
  }

  async function clearDefaultDatabase(connectionId: string) {
    const config = getConfig(connectionId);
    if (!config?.database || !canClearDefaultDatabase(config.db_type)) return;
    await updateConnection(config, { patch: { database: undefined } });
  }

  function isDefaultDatabase(connectionId: string, database: string): boolean {
    const config = getConfig(connectionId);
    if (config?.db_type === "cloudflare-d1") return database === "main";
    return config?.database === database && database !== "";
  }

  async function setDefaultSchema(connectionId: string, schema: string) {
    const config = getConfig(connectionId);
    const defaultSchema = schema.trim();
    if (!config || !defaultSchema || config.default_schema === defaultSchema || (config.db_type === "xugu" && isXuguSyntheticScope(defaultSchema))) return;
    await updateConnection(config, { patch: { default_schema: defaultSchema } });
  }

  async function clearDefaultSchema(connectionId: string) {
    const config = getConfig(connectionId);
    if (!config?.default_schema) return;
    await updateConnection(config, { patch: { default_schema: undefined } });
  }

  function isDefaultSchema(connectionId: string, schema: string): boolean {
    return getConfig(connectionId)?.default_schema === schema && schema !== "";
  }

  function getRedisDatabaseAlias(connectionId: string, database: string | number): string | undefined {
    return redisDatabaseAlias(getConfig(connectionId)?.redis_database_aliases, database);
  }

  async function setRedisDatabaseAlias(connectionId: string, database: string | number, alias?: string) {
    const index = typeof database === "number" ? database : Number(database);
    if (!Number.isInteger(index) || index < 0) return;
    return runConnectionConfigWrite(connectionId, async () => {
      const config = getConfig(connectionId);
      if (!config || config.db_type !== "redis") return;
      const key = String(index);
      const aliases = { ...config.redis_database_aliases };
      const normalizedAlias = alias?.trim() || "";
      if (normalizedAlias) aliases[key] = normalizedAlias;
      else delete aliases[key];

      const redisDatabaseAliases = normalizeRedisDatabaseAliases(aliases);
      await persistConnections([{ ...config, redis_database_aliases: redisDatabaseAliases }]);
      connections.value = connections.value.map((connection) => (connection.id === connectionId ? { ...connection, redis_database_aliases: redisDatabaseAliases } : connection));

      const node = findNode(treeNodes.value, `${connectionId}:db${key}`);
      if (node?.type === "redis-db") {
        node.label = redisDatabaseLabel(index, redisDatabaseAliases, node.totalKeyCount);
      }
    });
  }

  async function setVisibleDatabases(connectionId: string, databaseNames: string[]) {
    const config = getConfig(connectionId);
    if (!config) return;
    await updateVisibleDatabasesConfig(connectionId, normalizeVisibleDatabaseSelection(databaseNames, databaseNames));
    await reloadConnectionDatabaseChildren(connectionId);
  }

  // 显式勾选 + 通配符模式一并保存（#7164）：模式对之后新建的库持续生效
  async function setVisibleDatabaseFilter(connectionId: string, databaseNames: string[] | undefined, patterns: string[]) {
    const config = getConfig(connectionId);
    if (!config) return;
    const normalizedPatterns = patterns.map((pattern) => pattern.trim()).filter((pattern) => pattern !== "");
    await updateNavigationVisibility(connectionId, "", { filterSchemas: false, databaseNames: databaseNames?.length ? normalizeVisibleDatabaseSelection(databaseNames, databaseNames) : undefined, databasePatterns: normalizedPatterns.length ? normalizedPatterns : undefined });
    invalidateCompletionCache(connectionId);
    rebuildTreeNodes();
    await reloadConnectionDatabaseChildren(connectionId);
  }

  function pruneDatabaseVGroups(scope: TableVGroupScope, names: readonly string[]) {
    const key = tableVGroupScopeKey(scope);
    const current = key ? tableVGroupLayouts.value[key] : undefined;
    if (!key || !current) return;
    const next = pruneTableVGroupMembersOp(current, new Set(names));
    if (next !== current) updateTableVGroupLayout(scope, key, next);
  }

  function recordPrimaryVisibleObjectNames(connectionId: string, objectNames: readonly string[]) {
    const names = [...objectNames];
    const existing = primaryVisibleObjectNames.value[connectionId];
    if (existing?.length === names.length && existing.every((name, index) => name === names[index])) return;
    primaryVisibleObjectNames.value = { ...primaryVisibleObjectNames.value, [connectionId]: names };
  }

  function clearPrimaryVisibleObjectNames(connectionId: string) {
    if (!(connectionId in primaryVisibleObjectNames.value)) return;
    const next = { ...primaryVisibleObjectNames.value };
    delete next[connectionId];
    primaryVisibleObjectNames.value = next;
  }

  function getSidebarVisibleFilterSummary(connectionId: string) {
    const config = getConfig(connectionId);
    if (config?.db_type === "nacos") return nacosVisibleNamespaceSummary(config, primaryVisibleObjectNames.value[connectionId]);
    return config ? sidebarVisibleFilterSummary(config, primaryVisibleObjectNames.value[connectionId]) : null;
  }

  function scheduleMissingPrimaryVisibleObjectNamesRefresh(connectionId: string, config: ConnectionConfig | undefined, options?: LoadTreeOptions) {
    if (options?.force || !config || primaryVisibleObjectNames.value[connectionId] || primaryVisibleObjectRefreshInFlight.has(connectionId)) return;
    if (!connectionCanConfigureSidebarVisibleDatabases(config.db_type) || !connectionHasConfiguredSidebarVisibleFilter(config)) return;
    primaryVisibleObjectRefreshInFlight.add(connectionId);
    void loadDatabases(connectionId, { force: true, connectedOnly: true })
      .catch(() => undefined)
      .finally(() => primaryVisibleObjectRefreshInFlight.delete(connectionId));
  }

  async function clearVisibleDatabases(connectionId: string) {
    const config = getConfig(connectionId);
    if (!config || (!Array.isArray(config.visible_databases) && !visibleDatabasePatternsAreEnabled(config.visible_database_patterns))) return;
    await updateNavigationVisibility(connectionId, "", { filterSchemas: false });
    await reloadConnectionDatabaseChildren(connectionId);
  }

  async function ensureVisibleDatabase(connectionId: string, databaseName: string) {
    // Callers reload the databases next; a paged list then keeps the new one in view.
    requestPagedTreeChild(connectionId, (node) => isDatabaseFolderMemberType(node) && node.database === databaseName);
    const config = getConfig(connectionId);
    if (!config) return;
    const visibleDatabases = appendVisibleDatabaseSelection(config.visible_databases, databaseName);
    if (visibleDatabases === config.visible_databases) return;
    await updateVisibleDatabasesConfig(connectionId, visibleDatabases);
  }

  async function updateVisibleDatabasesConfig(connectionId: string, visibleDatabases: string[] | undefined) {
    if (!getConfig(connectionId)) return;
    await updateNavigationVisibility(connectionId, "", { filterSchemas: false, databaseNames: visibleDatabases, preserveDatabasePatterns: true });
  }

  async function setVisibleSchemas(connectionId: string, database: string, schemaNames: string[], candidates: { names: string[]; systemNames: ReadonlySet<string> }) {
    const config = getConfig(connectionId);
    if (!config) return;
    const key = schemaVisibilityDatabaseKey(config, database);
    await updateNavigationVisibility(connectionId, key, { filterSchemas: true, schemaNames, schemaCandidates: candidates.names, systemSchemaNames: candidates.systemNames });
    await reloadSchemaChildren(connectionId, database);
  }

  async function updateNavigationVisibility(
    connectionId: string,
    database: string,
    patch: {
      showSystemSchemas?: boolean;
      schemaNames?: string[];
      schemaCandidates?: string[];
      systemSchemaNames?: ReadonlySet<string>;
      resetSchemaVisibility?: boolean;
      databaseNames?: string[];
      databasePatterns?: string[];
      filterSchemas: boolean;
      updateFilter?: boolean;
      clearLegacyDatabaseFilter?: boolean;
      preserveDatabasePatterns?: boolean;
      expectedFingerprint?: string;
    },
  ) {
    const initial = getConfig(connectionId);
    if (!initial) throw new Error("Connection not found");
    const expectedFingerprint = patch.expectedFingerprint ?? connectionConfigFingerprint(initial);
    const update = { ...patch, schemaNames: patch.schemaNames?.slice(), databaseNames: patch.databaseNames?.slice() };
    const apply = (config: ConnectionConfig): ConnectionConfig => {
      const next = { ...config };
      if (update.showSystemSchemas !== undefined) next.show_system_schemas = update.showSystemSchemas;
      if (update.filterSchemas && update.updateFilter !== false && (update.schemaCandidates || update.resetSchemaVisibility)) {
        const visibility = config.schema_visibility;
        const names = update.schemaCandidates ?? [];
        const systemNames = update.systemSchemaNames ?? new Set<string>();
        const previous = schemaVisibilityNeedsMigration(config, database) ? migrateSchemaVisibility(config, database, names, systemNames).databases[database] : visibility?.databases[database];
        next.schema_visibility = {
          migrate_legacy: visibility?.migrate_legacy ?? true,
          databases: { ...visibility?.databases, [database]: update.resetSchemaVisibility ? {} : schemaVisibilityOverrides(names, update.schemaNames ?? [], systemNames, previous) },
        };
      } else if (update.filterSchemas && update.updateFilter !== false) {
        let schemas = { ...config.visible_schemas };
        if (update.schemaNames !== undefined) schemas = { ...schemas, [database]: [...update.schemaNames] };
        else delete schemas[database];
        next.visible_schemas = Object.keys(schemas).length ? schemas : undefined;
        if (update.clearLegacyDatabaseFilter) {
          next.visible_databases = undefined;
          next.visible_database_patterns = undefined;
        }
      } else if (!update.filterSchemas && update.updateFilter !== false) {
        next.visible_databases = update.databaseNames?.slice();
        if (!update.preserveDatabasePatterns) next.visible_database_patterns = update.databasePatterns?.slice();
      }
      return next;
    };
    return runConnectionConfigWrite(connectionId, async () => {
      const config = getConfig(connectionId);
      if (!config || expectedFingerprint !== connectionConfigFingerprint(config)) throw new Error(SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE);
      await persistConnections([apply(config)]);
      const current = getConfig(connectionId);
      if (!current || expectedFingerprint !== connectionConfigFingerprint(current)) throw new Error(SUPERSEDED_CONNECTION_ATTEMPT_MESSAGE);
      const committed = apply(current);
      connections.value = connections.value.map((connection) => (connection.id === connectionId ? committed : connection));
      if (update.schemaCandidates || update.resetSchemaVisibility) invalidateCompletionSchemaChoices(connectionId, connectionUsesVisibleSchemaFilter(committed) ? undefined : database);
      if (JSON.stringify(current.visible_databases) !== JSON.stringify(committed.visible_databases) || JSON.stringify(current.visible_database_patterns) !== JSON.stringify(committed.visible_database_patterns)) delete completionDatabasesCache.value[connectionId];
      rebuildTreeNodes();
      return committed;
    });
  }

  function reprojectNavigationPresentation(node: TreeNode, invalidate = true) {
    if (!["connection", "connection-group", "database", "schema", "doris-catalog", "linked-server-root", "linked-server", "linked-server-catalog", "linked-server-schema"].includes(node.type)) return;
    for (const child of node.children ?? []) reprojectNavigationPresentation(child, invalidate);
    if (!node.connectionId || !node.children || !["schema", "database", "linked-server-schema"].includes(node.type)) return;
    if (node.children.some((child) => child.type === "schema" || child.type === "linked-server-schema" || child.type === "database")) return;
    const config = getConfig(node.connectionId);
    if (sidebarNavigationSettings(useSettingsStore().editorSettings, node.connectionId).sidebarObjectDisplay !== "grouped") return;
    const databaseType = effectiveDatabaseTypeForConnection(config);
    if (node.children.some((child) => objectTypesForGroupNode(child.type, databaseType))) return;
    const groups = buildObjectGroupPlaceholderNodes({
      nodeId: node.id,
      connectionId: node.connectionId,
      database: node.database ?? "",
      schema: node.schema,
      objectTypes: sidebarObjectTypesForScope(config, node.database, node.schema),
      groupOverrides: driverProfileObjectTreeProfileForConnection(config)?.groupOverrides,
    });
    const kinds = new Set(groups.flatMap((group) => objectTypesForGroupNode(group.type, databaseType) ?? []));
    const objectNodeTypes = new Set<TreeNodeType>(["table", "view", "materialized_view", "procedure", "function", "trigger", "event", "sequence", "index", "synonym", "job", "package", "package-body", "type", "type-body"]);
    const kind = (child: TreeNode) => normalizedObjectTreeKind(child.tableType ?? child.type.replaceAll("-", "_").toUpperCase());
    const objectNodes = node.children.filter((child) => child.vgroupId || (objectNodeTypes.has(child.type) && kinds.has(kind(child))));
    if (!objectNodes.length && !isTreeNodeChildrenLoaded(node.id)) return;
    const completeTables = !node.isLoading && isTreeNodeChildrenLoaded(node.id) && node.objectCount !== undefined && !node.oracleNavigationStatus && !node.children.some((child) => child.type === "load-more");
    if (invalidate) finishTreeNodeLoad(beginTreeNodeLoad(node));
    const remaining = new Set(objectNodes);
    for (const group of groups) {
      Object.assign(group, { catalog: node.catalog, linkedServer: node.linkedServer, linkedCatalog: node.linkedCatalog, linkedSchema: node.linkedSchema });
      const types = objectTypesForGroupNode(group.type, databaseType) ?? [];
      group.children = objectNodes.filter((child) => (child.vgroupId ? group.type === `group-${child.vgroupKind ?? "tables"}` : types.includes(kind(child))));
      group.children.forEach((child) => remaining.delete(child));
      group.oracleNavigationStatus = node.oracleNavigationStatus;
      if (group.type === "group-tables" && completeTables && !group.children.some((child) => child.vgroupId)) {
        group.objectCount = group.children.length;
        loadedTreeNodeChildrenIds.value.add(group.id);
      }
    }
    node.children = [...groups, ...node.children.filter((child) => !objectNodes.includes(child) && child.type !== "load-more"), ...remaining];
  }

  async function refreshNavigationPresentation(connectionId: string, options?: { visibilityChanged?: boolean }) {
    if (!connectedIds.value.has(connectionId)) return;
    const node = findConnectionNode(connectionId);
    if (!node) return;
    if (options?.visibilityChanged) await refreshTreeNode(node, { visibilityOnly: true });
    else reprojectNavigationPresentation(node);
  }

  async function clearVisibleSchemas(connectionId: string, database: string) {
    const config = getConfig(connectionId);
    if (!config || (!config.visible_schemas && !config.schema_visibility)) return;
    const key = schemaVisibilityDatabaseKey(config, database);
    if (config.schema_visibility) await updateNavigationVisibility(connectionId, key, { filterSchemas: true, resetSchemaVisibility: true });
    else await updateVisibleSchemasConfig(connectionId, key, undefined);
    await reloadSchemaChildren(connectionId, database);
  }

  async function updateVisibleSchemasConfig(connectionId: string, database: string, schemaNames: string[] | undefined) {
    if (!getConfig(connectionId)) return;
    await updateNavigationVisibility(connectionId, database, { filterSchemas: true, schemaNames });
  }

  async function captureSidebarSchemaRenameTarget(config: ConnectionConfig): Promise<string | undefined> {
    if (config.one_time || ephemeralConnectionIds.has(config.id)) return;
    const urlAuthority = (url: string | undefined) => {
      try {
        return new URL((url ?? "").trim().replace(/^jdbc:/, "")).host || null;
      } catch {
        return null;
      }
    };
    const stamp = await api.capturePostgresSchemaRenameTarget(
      config.id,
      {
        host: config.host,
        port: config.port,
        username: config.username,
        database: resolveDefaultDatabase(config, []),
        urlAuthority: urlAuthority(config.connection_string),
        transport: (config.transport_layers ?? [])
          .filter((layer) => layer.enabled !== false)
          .map((layer) => ({
            kind: layer.type,
            profileId: layer.profile_id ?? "",
            host: layer.type === "http_tunnel" ? (urlAuthority(layer.url) ?? "") : layer.host,
            port: layer.type === "http_tunnel" ? null : layer.port,
            username: layer.type === "http_tunnel" ? "" : layer.type === "ssh" ? layer.user : (layer.username ?? ""),
          })),
      },
      config.postgres_schema_rename_proof,
    );
    if (!stamp) throw new Error(i18n.global.t("contextMenu.renameSchemaTargetChanged"));
    return stamp;
  }

  async function updateSidebarPreferencesAfterSchemaRename(connectionId: string, database: string, oldName: string, newName: string, catalog: string | undefined, expected: { fingerprint: string; revision: number; stamp?: string }) {
    if (oldName === newName) return;
    const matchesExpected = (config: ConnectionConfig | undefined): config is ConnectionConfig => !!config && connectionStateRevision(connectionId) === expected.revision && connectionConfigFingerprint(config) === expected.fingerprint;
    await runConnectionConfigWrite(connectionId, async () => {
      let config = getConfig(connectionId);
      if (!matchesExpected(config)) return;
      let stored: import("@/types/database").PostgresSchemaRenamePreferences | undefined;
      const migrateSelection = () => {
        const container: RelationalNavigationContainer = { connectionId, database, catalog, kind: "schema" };
        try {
          const saved = globalThis.localStorage?.getItem("dbx-relational-navigation-scopes");
          if (saved) relationalNavigationSelections.value = parseRelationalNavigationSelections(saved);
        } catch {}
        const selection = relationalNavigationSelections.value[relationalNavigationContainerKey(container)];
        if (selection?.kind === "named" && selection.name === oldName) setRelationalNavigationSelection(container, { kind: "named", name: newName });
      };
      if (expected.stamp) {
        try {
          const response = await api.savePostgresSchemaRenamePreferences(connectionId, database, oldName, newName, expected.stamp);
          config = getConfig(connectionId);
          if (!response || !matchesExpected(config)) return;
          stored = response;
        } catch (error) {
          if (matchesExpected(getConfig(connectionId))) migrateSelection();
          throw error;
        }
      } else if (!config.one_time && !ephemeralConnectionIds.has(config.id)) {
        return;
      }

      const key = schemaVisibilityDatabaseKey(config, database);
      const visibleSchemas = { ...config.visible_schemas };
      const previousNames = visibleSchemas[key];
      if (stored) {
        if (stored.visibleSchemas) visibleSchemas[key] = stored.visibleSchemas;
        else delete visibleSchemas[key];
      } else if (previousNames?.includes(oldName)) {
        visibleSchemas[key] = [...new Set(previousNames.map((name) => (name === oldName ? newName : name)))];
      }
      const visibility = config.schema_visibility;
      const overrides = visibility?.databases[key];
      let renamedVisibility = visibility;
      if (stored) {
        const databases = { ...visibility?.databases };
        if (stored.schemaVisibility) databases[key] = stored.schemaVisibility;
        else delete databases[key];
        if (visibility || stored.migrateLegacy !== null) renamedVisibility = { migrate_legacy: stored.migrateLegacy ?? visibility?.migrate_legacy ?? true, databases };
      } else if (visibility && overrides && Object.prototype.hasOwnProperty.call(overrides, oldName)) {
        const renamedOverrides = { ...overrides, [newName]: overrides[oldName] };
        delete renamedOverrides[oldName];
        renamedVisibility = { ...visibility, databases: { ...visibility.databases, [key]: renamedOverrides } };
      }

      const defaultSchema = stored ? (stored.defaultSchema ?? undefined) : config.default_schema === oldName && resolveDefaultDatabase(config, []) === database ? newName : config.default_schema;
      const patch = {
        default_schema: defaultSchema,
        visible_schemas: Object.keys(visibleSchemas).length ? visibleSchemas : undefined,
        schema_visibility: renamedVisibility,
      };
      migrateSelection();
      connections.value = connections.value.map((connection) => (connection.id === connectionId ? { ...connection, ...patch } : connection));
      invalidateCompletionCache(connectionId, database);
      rebuildTreeNodes();
    });
  }

  // Catalog-less generic JDBC servers (e.g. Zenith / GaussDB 100) only report the
  // placeholder default database, so a collapsed node would hide every schema.
  // Open it right away so the schema list shows when the connection is opened.
  async function expandCatalogLessJdbcDefaultDatabase(connectionNode: TreeNode | null, config: ConnectionConfig | undefined) {
    if (!connectionNode || config?.db_type !== "jdbc" || !connectionShouldDiscoverJdbcSchemas(config)) return;
    const databaseNodes = stripTableVGroupsFromChildren(connectionNode.children ?? []).filter((child) => child.type === "database");
    if (databaseNodes.length !== 1 || databaseNodes[0].database !== "") return;
    const defaultNodeId = databaseNodes[0].id;
    try {
      await loadTreeNodeChildren(databaseNodes[0]);
    } catch {
      // Schema loading records its own error on the node; keep the database list usable.
    }
    const liveNode = findNode(treeNodes.value, defaultNodeId);
    if (liveNode) liveNode.isExpanded = true;
  }

  async function reloadSchemaChildren(connectionId: string, ...databases: string[]) {
    const config = getConfig(connectionId);
    if (!config) return;
    const databaseKeys = new Set(databases.map((database) => database || config.database || ""));
    clearLoadedChildrenCache(connectionId);
    for (const database of databaseKeys) clearLoadedChildrenCache(`${connectionId}:${database}`);
    await loadDatabases(connectionId, { force: true });
    // Filtered schemas must be refreshed for the current database and any open siblings.
    // Collapsed siblings use their invalidated cache when the user opens them later.
    for (const [index, database] of [...databaseKeys].entries()) {
      const dbNode = findNode(treeNodes.value, `${connectionId}:${database}`);
      if (dbNode && (index === 0 || dbNode.isExpanded)) {
        await loadTreeNodeChildren(dbNode, { force: true });
      }
    }
  }

  async function reloadConnectionDatabaseChildren(connectionId: string) {
    const config = getConfig(connectionId);
    if (!config) return;
    clearLoadedChildrenCache(connectionId);
    if (config.db_type === "redis") {
      await loadRedisDatabases(connectionId);
    } else if (config.db_type === "etcd") {
      await loadEtcdRoot(connectionId);
    } else if (config.db_type === "zookeeper") {
      await loadZooKeeperRoot(connectionId);
    } else if (config.db_type === "consul") {
      await loadConsulRoot(connectionId);
    } else if (config.db_type === "mongodb") {
      await loadMongoDatabases(connectionId);
    } else if (config.db_type === "dynamodb") {
      await loadDynamoDbTables(connectionId);
    } else if (config.db_type === "elasticsearch" || config.db_type === "easysearch" || config.db_type === "meilisearch" || config.db_type === "solr" || config.db_type === "couchdb") {
      // Reload: list indices/cores.
      await loadElasticsearchIndices(connectionId);
    } else if (config.db_type === "milvus") {
      await loadMilvusDatabases(connectionId);
    } else if (config.db_type === "qdrant" || config.db_type === "weaviate" || config.db_type === "chromadb") {
      await loadVectorCollections(connectionId);
    } else if (config.db_type === "mq") {
      await loadMqTenants(connectionId, { force: true });
    } else if (config.db_type === "mqtt") {
      await loadMqttTopics(connectionId);
    } else if (config.db_type === "nacos") {
      await loadNacosNamespaces(connectionId, { force: true });
    } else if (config.db_type === "plugin") {
      return;
    } else {
      await loadDatabases(connectionId, { force: true });
    }
  }

  /**
   * Query whether this connection already has a transient password stored in the
   * backend session-credential store (a `save_password === false` connection that
   * was connected once this run). Used to skip the interactive password prompt on
   * later connects. Only returns a boolean — the password itself never leaves the
   * backend process memory.
   */
  async function hasSessionCredential(connectionId: string): Promise<boolean> {
    try {
      return await api.sessionCredentialStatus(connectionId);
    } catch {
      // Status query failure is treated as "no credential": falling back to the
      // interactive prompt is the safe, well-known path.
      return false;
    }
  }

  async function retireSessionCredentialIfPresent(connectionId: string): Promise<void> {
    if (!(await api.sessionCredentialStatus(connectionId))) return;
    try {
      await api.forgetSessionCredential(connectionId);
    } catch (error) {
      const alreadyGone = `Connection has no transient session credential to forget: ${connectionId}`;
      if (connectionErrorMessage(error) === alreadyGone && !(await api.sessionCredentialStatus(connectionId))) return;
      throw error;
    }
  }

  /**
   * Prompt for a transient password when saving is disabled, or when a server
   * confirms that a metadata-only synced connection sent no password. The
   * password is used for the immediate `connectDb` call and is persisted only
   * after a successful connection when the user selects "remember password".
   */
  async function ensureConnectionPassword(config: ConnectionConfig, force = false): Promise<{ config: ConnectionConfig; rememberPassword: boolean }> {
    if (!force && (config.save_password !== false || (config.password && !isSavedCredential(config.password)))) return { config, rememberPassword: false };
    const { useConnectionPasswordPromptStore } = await import("@/stores/connectionPasswordPromptStore");
    const result = await useConnectionPasswordPromptStore().requestPassword({
      connectionId: config.id,
      connectionName: config.name,
    });
    if (!result) throw new Error(CONNECTION_PASSWORD_REQUIRED_MESSAGE);
    return { config: { ...config, password: result.password }, rememberPassword: result.rememberPassword };
  }

  /**
   * Manifest re-check for plugin connections that the save_password heuristic
   * already flagged. The prompt can only fill the `password`-bound field, so
   * when the manifest does not require it for the connection's external_config
   * (SSH private-key / agent auth), connecting proceeds without prompting
   * instead of failing with "Password is required". Non-plugin configs always
   * prompt (the heuristic decided already). Callers must evaluate
   * `connectionNeedsPasswordPrompt` synchronously first so the common
   * no-prompt path keeps its microtask cadence.
   */
  async function pluginConnectionPasswordPromptNeeded(config: ConnectionConfig): Promise<boolean> {
    if (config.db_type !== "plugin") return true;
    if (!config.plugin_id || !config.plugin_connection_provider) return false;
    try {
      const registry = createFrontendPluginRegistry(await api.listPlugins(), currentLocale());
      const provider = registry.listConnectionProviders().find((entry) => entry.plugin.manifest.id === config.plugin_id && entry.contribution.id === config.plugin_connection_provider);
      if (!provider) return false;
      return pluginConnectionNeedsPasswordPrompt(provider.contribution.fields, config.external_config);
    } catch {
      // Manifest unavailable: keep the pre-manifest behavior (prompt) instead of
      // silently connecting a connection that may genuinely need a password.
      return true;
    }
  }

  async function persistRememberedConnectionPassword(config: ConnectionConfig, rememberPassword: boolean, expectedConfigFingerprint: string, localAttempt: number): Promise<string | undefined> {
    if (!rememberPassword || !isCurrentLocalConnectionAttempt(config.id, localAttempt)) return;
    return runConnectionConfigWrite(config.id, async () => {
      const initial = getConfig(config.id);
      if (!isCurrentLocalConnectionAttempt(config.id, localAttempt) || !initial || connectionConfigFingerprint(initial) !== expectedConfigFingerprint) return;
      await persistConnections([{ ...initial, password: config.password, save_password: true }]);
      const current = getConfig(config.id);
      if (!isCurrentLocalConnectionAttempt(config.id, localAttempt) || !current || connectionConfigFingerprint(current) !== expectedConfigFingerprint) {
        await persistConnections(current && !current.one_time ? [current] : [], current && !current.one_time ? [] : [config.id]);
        return;
      }
      const committed = { ...current, password: config.password, save_password: true };
      connections.value = connections.value.map((connection) => (connection.id === config.id ? committed : connection));
      rebuildTreeNodes();
      return connectionConfigFingerprint(committed);
    });
  }

  async function retryConnectAfterExpiredPassword(config: ConnectionConfig, localAttempt: number, error: unknown, defaultRememberPassword: boolean): Promise<{ config: ConnectionConfig; id: string; rememberPassword: boolean; overrideRememberPassword: boolean }> {
    const message = connectionErrorMessage(error);
    if (!isMysqlPasswordExpiredFailure(config, message)) throw error;
    const { useExpiredPasswordPromptStore } = await import("@/stores/expiredPasswordPromptStore");
    const prompted = await useExpiredPasswordPromptStore().requestPasswordReset({
      connectionId: config.id,
      connectionName: config.name,
      username: config.username || undefined,
      defaultUpdateSavedPassword: config.save_password !== false || defaultRememberPassword,
      onSubmit: (newPassword) => api.changeExpiredPassword(config, newPassword),
    });
    if (!prompted) throw error;
    const updatedConfig = { ...config, password: prompted.newPassword };
    ensureLocalConnectionAttemptActive(updatedConfig.id, localAttempt);
    const id = await withConnectionAttemptTimeout(api.connectDb(updatedConfig, localAttempt), updatedConfig);
    return {
      config: updatedConfig,
      id,
      rememberPassword: prompted.updateSavedPassword,
      overrideRememberPassword: true,
    };
  }

  async function connectDbWithPasswordRetry(
    config: ConnectionConfig,
    localAttempt: number,
    defaultRememberPassword = false,
  ): Promise<{ config: ConnectionConfig; id: string; rememberPassword: boolean; overrideRememberPassword?: boolean; oracleConnectVariant?: ConnectionConfig["oracle_connection_type"] }> {
    if (config.db_type === "oracle" && !config.one_time && config.oracle_connection_type !== "tns" && !config.connection_string?.trim()) {
      const result = await withConnectionAttemptTimeout(api.connectDbWithInfo(config, localAttempt), config);
      return { config, id: result.id, rememberPassword: false, oracleConnectVariant: result.oracleConnectVariant };
    }
    try {
      const id = await withConnectionAttemptTimeout(api.connectDb(config, localAttempt), config);
      return { config, id, rememberPassword: false };
    } catch (error) {
      const message = connectionErrorMessage(error);
      if (isMysqlPasswordExpiredFailure(config, message)) {
        return retryConnectAfterExpiredPassword(config, localAttempt, error, defaultRememberPassword);
      }
      if (!isMysqlMissingPasswordFailure(config, message) && !isSqliteMissingEncryptionPasswordFailure(config, message)) throw error;
      const prompted = await ensureConnectionPassword(config, true);
      config = prompted.config;
      ensureLocalConnectionAttemptActive(config.id, localAttempt);
      try {
        const id = await withConnectionAttemptTimeout(api.connectDb(config, localAttempt), config);
        return { config, id, rememberPassword: prompted.rememberPassword };
      } catch (retryError) {
        if (isMysqlPasswordExpiredFailure(config, connectionErrorMessage(retryError))) {
          return retryConnectAfterExpiredPassword(config, localAttempt, retryError, defaultRememberPassword || prompted.rememberPassword);
        }
        throw retryError;
      }
    }
  }

  async function connect(config: ConnectionConfig) {
    config = normalizeConnection(config);
    const passwordChangeState = passwordChangeReconnectRequired.get(config.id);
    if (passwordChangeState === "retiring") throw new Error(i18n.global.t("userAdmin.passwordChangedCleanupFailed"));
    let expectedConfigFingerprint = connectionConfigFingerprint(getConfig(config.id) ?? config);
    if (getBlockingDisconnectInFlight(config.id)) await waitForBlockingDisconnectInFlight(config.id);
    if (passwordChangeReconnectRequired.get(config.id) !== passwordChangeState) throw new Error(i18n.global.t("userAdmin.passwordChangedReconnect"));
    // 用户显式连接：清掉自动重连冷却，保证“点连接/重试”永远真的会再试一次。
    clearAutomaticReconnectCooldown(config.id);
    const localAttempt = beginLocalConnectionAttempt(config.id);
    const metadataRevision = connectionStateRevision(config.id);
    try {
      let rememberPassword = false;
      if (passwordChangeState === "ready") {
        const prompted = await ensureConnectionPassword({ ...config, password: "", save_password: false }, true);
        config = prompted.config;
        rememberPassword = prompted.rememberPassword;
      } else if (connectionNeedsPasswordPrompt(config) && (await pluginConnectionPasswordPromptNeeded(config)) && (isConnectionClosedByUser(config.id) || !(await hasSessionCredential(config.id)))) {
        const prompted = await ensureConnectionPassword(config);
        config = prompted.config;
        rememberPassword = prompted.rememberPassword;
      }
      await beforeConnectHandler?.(config);
      if (config.db_type === "sqlserver") {
        await ensureSqlServerLegacyCompatibilityComponentInstalled(config);
      }
      ensureLocalConnectionAttemptActive(config.id, localAttempt);
      const connection = await connectDbWithPasswordRetry(config, localAttempt, rememberPassword);
      config = connection.config;
      rememberPassword = connection.overrideRememberPassword ? connection.rememberPassword : rememberPassword || connection.rememberPassword;
      const id = connection.id;
      const isCurrentMetadata = () => isCurrentConnectionStateRevision(config.id, metadataRevision) && (isCurrentLocalConnectionAttempt(config.id, localAttempt) || (successfulLocalConnectionAttempts.get(config.id) === localAttempt && connectedIds.value.has(id)));
      await ensureLocalConnectionAttemptActiveAfterConnectResult(config.id, localAttempt, id);
      await syncMongoLegacyDriverFallback(id, config);
      await ensureLocalConnectionAttemptActiveAfterConnectResult(config.id, localAttempt, id);
      expectedConfigFingerprint = applyOracleConnectMode(id, connection.oracleConnectVariant, expectedConfigFingerprint);
      const refreshMetadataBeforeReady = config.db_type === "kingbase" || (config.db_type === "gaussdb" && gaussdbConnectionMode(config) === "dws");
      if (config.db_type !== "plugin" && refreshMetadataBeforeReady) {
        // Kingbase parsing needs the live mode; DWS needs the current product version.
        // Metadata remains optional: refreshConnectedDatabaseInfo swallows failures.
        await refreshConnectedDatabaseInfo(id, { ...config, id }, expectedConfigFingerprint, isCurrentMetadata);
        await ensureLocalConnectionAttemptActiveAfterConnectResult(config.id, localAttempt, id);
      }
      passwordChangeReconnectRequired.delete(config.id);
      activeConnectionId.value = id;
      markConnectionConnected(id);
      // 显式连接成功即结束"用户已关闭"状态：页签界面随后的被动唤醒可以正常参与。
      clearConnectionClosedByUser(config.id);
      clearConnectionClosedByUser(id);
      if (config.db_type !== "plugin") {
        await refreshConnectionIdentifierQuote(id, { ...config, id });
        ensureLocalConnectionAttemptActive(config.id, localAttempt);
        // Compatibility modes warm asynchronously; the QueryEditor watcher and the
        // backend's own A-mode/EXISTS validation make a cold map safe.
        void refreshConnectionDatabaseModes(id, { ...config, id });
      }
      if (id !== config.id) markSuccessfulLocalConnectionAttempt(config.id, localAttempt);
      markSuccessfulLocalConnectionAttempt(id, localAttempt);
      markConnectionHealthChecked(id);
      clearConnectionError(config.id);
      if (id !== config.id) clearConnectionError(id);
      clearAutomaticReconnectCooldown(config.id);
      if (id !== config.id) clearAutomaticReconnectCooldown(id);

      const existing = findConnectionNode(id);
      if (existing) {
        existing.label = config.name;
        existing.type = "connection";
        existing.searchAliases = connectionSidebarSearchAliases(config);
        existing.connectionId = id;
        existing.comment = config.note || null;
        existing.children = existing.children || [];
      } else {
        treeNodes.value.push({
          id,
          label: config.name,
          type: "connection",
          searchAliases: connectionSidebarSearchAliases(config),
          connectionId: id,
          isExpanded: false,
          children: [],
          comment: config.note || null,
        });
      }
      let metadataConfigFingerprint = expectedConfigFingerprint;
      try {
        metadataConfigFingerprint = (await persistRememberedConnectionPassword(config, rememberPassword, expectedConfigFingerprint, localAttempt)) ?? expectedConfigFingerprint;
      } catch (error) {
        if (isCurrentLocalConnectionAttempt(config.id, localAttempt)) setConnectionError(id, i18n.global.t("connection.rememberPasswordSaveFailed", { message: connectionErrorMessage(error) }), true);
      }
      ensureLocalConnectionAttemptActive(config.id, localAttempt);
      if (config.db_type !== "plugin" && !refreshMetadataBeforeReady) void refreshConnectedDatabaseInfo(id, { ...config, id }, metadataConfigFingerprint, isCurrentMetadata);
      scheduleRelationalNavigationInitialization(id);
      return id;
    } catch (e) {
      if (isCancelledLocalConnectionAttempt(config.id, localAttempt)) {
        throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
      }
      if (isCancelledConnectionAttempt(e) || isSupersededConnectionAttempt(e)) {
        if (isCurrentLocalConnectionAttempt(config.id, localAttempt)) clearConnectionError(config.id);
      } else {
        recordConnectionError(config.id, e);
      }
      throw e;
    } finally {
      finishLocalConnectionAttempt(config.id, localAttempt);
    }
  }

  async function cancelConnecting(connectionId: string): Promise<boolean> {
    const localAttempt = getLocalConnectionAttempt(connectionId);
    if (localAttempt == null) return false;
    const disconnectRequest = startCancelDisconnectRequest(connectionId, localAttempt);
    const cancelled = cancelLocalConnectionAttempt(connectionId);
    if (!cancelled) return false;
    clearConnectionError(connectionId);
    connectedIds.value.delete(connectionId);
    clearEtcdAccessCapabilities(connectionId);
    clearSidebarStorageCaches(connectionId);
    clearPrimaryVisibleObjectNames(connectionId);
    clearConnectionIdentifierQuote(connectionId);
    clearConnectionHealthCheck(connectionId);
    clearConnectionPrewarmState(connectionId);
    if (activeConnectionId.value === connectionId) activeConnectionId.value = null;
    invalidateCompletionCache(connectionId);
    cancelObjectDdlLoadsForConnection(connectionId);
    cancelObjectMetadataLoadsForConnection(connectionId);
    await disconnectRequest;
    return true;
  }

  /**
   * Marks a connection offline in the sidebar without the full teardown that
   * `disconnect` performs (no tab closing, no pool teardown). Used when a
   * plugin reports its live session died (e.g. `ssh/session/state
   * disconnected`) so the tree reflects the real transport state.
   */
  function markConnectionOffline(connectionId: string) {
    connectedIds.value.delete(connectionId);
    const node = findConnectionNode(connectionId);
    if (node) {
      node.isLoading = false;
    }
    clearConnectionHealthCheck(connectionId);
    clearConnectionPrewarmState(connectionId);
  }

  /**
   * Re-check one connection against the backend and grey it out when it has no pool left.
   *
   * The confirmation is the read-only `api.connectionIsOpen`, never `checkConnectionHealth`:
   * the latter removes unhealthy pools and is the path `ensureConnected` uses to reconnect, so
   * confirming with it would turn a background probe into a reconnect and an error banner.
   *
   * A failed confirm says nothing about the connection, so it leaves the sidebar untouched.
   */
  async function confirmConnectionLiveness(connectionId: string): Promise<void> {
    if (!connectionId || !connectedIds.value.has(connectionId)) return;
    const stateRevision = connectionStateRevision(connectionId);
    let open: boolean;
    try {
      open = await api.connectionIsOpen(connectionId);
    } catch (error) {
      console.warn("[DBX] connection liveness confirm failed:", error);
      return;
    }
    if (open) return;
    // A late confirm must not undo an explicit disconnect or a newer reconnect.
    if (!isCurrentConnectionStateRevision(connectionId, stateRevision)) return;
    if (!connectedIds.value.has(connectionId)) return;
    markConnectionOffline(connectionId);
  }

  /**
   * Apply a message from the backend connection-liveness channel (#4339).
   *
   * `lost` is published only once the connection has no pools left, but it is asynchronous, so
   * it is confirmed before the sidebar changes: a message generated before a reconnect but
   * delivered after it confirms as "open" and is dropped.
   *
   * `resync` is sent when the transport skipped messages. Those are gone for good, so every
   * connection this frontend still shows as connected is re-checked. Without it a dropped loss
   * would leave its sidebar green until the user happened to touch that connection — the very
   * bug this channel exists to fix.
   */
  async function handleConnectionLivenessMessage(message: ConnectionLivenessMessage): Promise<void> {
    if (!message) return;
    if (message.kind === "resync") {
      // Sequential on purpose: resync only happens after a transport lag, and one probe in
      // flight at a time keeps a large connected set from stampeding the backend.
      // Snapshot the ids: the confirm below removes entries from this set as it flips them.
      for (const connectionId of Array.from(connectedIds.value)) {
        await confirmConnectionLiveness(connectionId);
      }
      return;
    }
    // Defensive against a newer backend sending a kind this build does not know.
    if (message.kind !== "lost") return;
    await confirmConnectionLiveness(message.connectionId);
  }

  /**
   * 把连接标记为已连接，并记录本次会话建立的本地墙钟时间。
   *
   * 所有「连上」的路径都必须走这里，否则 `handleConnectionIdleClosed` 无法判断后端事件是否
   * 早于当前会话（见该函数的「迟到事件」说明）。
   */
  function markConnectionConnected(connectionId: string, notifyOtherWindows = true): void {
    connectedIds.value.add(connectionId);
    connectionConnectedAtMs.set(connectionId, Date.now());
    if (notifyOtherWindows) void notifyConnectionStateChanged({ connectionId });
  }

  async function syncSharedConnectionState(connectionId: string, closedByUser = false): Promise<void> {
    const config = getConfig(connectionId);
    if (!config || connectingIds.value.has(connectionId) || hasDisconnectInFlight(connectionId)) return;
    const revision = connectionStateRevision(connectionId);
    const fingerprint = connectionConfigFingerprint(config);
    const request = (sharedConnectionStateRequests.get(connectionId) ?? 0) + 1;
    sharedConnectionStateRequests.set(connectionId, request);
    let open: boolean;
    try {
      open = await api.connectionIsOpen(connectionId);
    } catch (error) {
      console.warn("[DBX][connection:state-confirm]", error);
      return;
    }
    const current = getConfig(connectionId);
    if (!current || connectionConfigFingerprint(current) !== fingerprint || !isCurrentConnectionStateRevision(connectionId, revision) || sharedConnectionStateRequests.get(connectionId) !== request || connectingIds.value.has(connectionId) || hasDisconnectInFlight(connectionId)) return;
    // Remote notifications are hints. Read the shared backend pool without
    // connecting, closing tabs, expanding the tree, or changing the selection.
    if (open) {
      if (!connectedIds.value.has(connectionId)) {
        markConnectionConnected(connectionId, false);
        clearConnectionError(connectionId);
        clearAutomaticReconnectCooldown(connectionId);
      }
      clearConnectionClosedByUser(connectionId);
    } else {
      if (connectedIds.value.has(connectionId)) {
        bumpConnectionStateRevision(connectionId);
        markConnectionOffline(connectionId);
      }
      if (closedByUser) markConnectionClosedByUser(connectionId);
    }
  }

  /**
   * 处理后端「空闲自动断开」事件（issue #12112）：某连接的连接池因空闲超过
   * `idle_disconnect_secs` 被后端关闭。
   *
   * 这是系统触发的断开，而非用户主动关闭，因此复用 `disconnect` 时传
   * `skipTabHandling: true` 跳过页签策略处理——无论用户配置的 `disconnectTabHandlingMode`
   * 为何，都保留该连接下已打开的查询页签与结果（与「删除连接」流程同一思路）；并传
   * `markClosedByUser: false`，不写「用户已关闭」标记，使页签下次被触发时能通过既有
   * `ensureConnected` 自动重连。
   *
   * 空值与幂等保护：缺少 connectionId、连接配置已删除、或该连接本就不在已连接集合中时
   * 直接返回，既不抛异常也不重复弹提示（后端可能对同一次断开重复发送事件）。
   *
   * 迟到事件保护：事件通道（web 端 SSE 尤其）可能有缓冲，事件可能在连接已经重新建立之后
   * 才到达；此时它描述的是上一个会话，直接忽略。否则会把刚建好的新会话一并断掉，并弹出
   * 误导性的「已空闲断开」提示。缺少 `closedAtMs`（旧后端）时退回原行为。
   */
  async function handleConnectionIdleClosed(payload: ConnectionIdleClosedEvent): Promise<void> {
    const connectionId = payload?.connectionId;
    if (!connectionId) return;
    // 已不在已连接集合（用户已手动断开，或此前已处理过该事件）时忽略，避免重复 toast。
    if (!connectedIds.value.has(connectionId)) return;
    const closedAtMs = Number(payload.closedAtMs);
    const connectedAtMs = connectionConnectedAtMs.get(connectionId);
    if (Number.isFinite(closedAtMs) && connectedAtMs !== undefined && connectedAtMs > closedAtMs) return;
    const config = getConfig(connectionId);
    if (!config) return;
    await disconnect(connectionId, { skipTabHandling: true, markClosedByUser: false });
    const seconds = config.idle_disconnect_secs ?? 0;
    useToast().toast(i18n.global.t("connection.idleDisconnectToast", { name: config.name || connectionId, seconds }), 5000);
  }

  /**
   * 断开连接。
   *
   * `options.skipTabHandling` 用于「删除连接」流程：删除时页签已按
   * `deleteConnectionTabHandlingMode` 处理过，这里只做会话清理，不能再套用
   * `disconnectTabHandlingMode`，否则会把刚保留下来的 SQL 页签又关掉。
   *
   * `options.markClosedByUser` 默认 true：这里的调用方基本上都是用户在侧栏按下
   * 「关闭连接」。系统侧释放（插件页签关闭后回收连接、改密码后的退役、删除连接）必须
   * 传 false，否则后续用户重新打开那个页签时会因为标记而连不上（见 `userClosedConnectionIds`）。
   */
  async function disconnect(connectionId: string, options: { skipTabHandling?: boolean; markClosedByUser?: boolean; expectedConfigFingerprint?: string } = {}) {
    const isExpectedConfigCurrent = () => {
      const config = getConfig(connectionId);
      return !options.expectedConfigFingerprint || (!!config && connectionConfigFingerprint(config) === options.expectedConfigFingerprint);
    };
    if (!isExpectedConfigCurrent()) return;
    const metadataDrain = cancelSchemaDiffTasksForConnection(connectionId, new Error(i18n.global.t("schemaDiff.connectionDisconnected")));
    const stateRevision = bumpConnectionStateRevision(connectionId);
    // 先写标记再清理：清理过程中存活下来的页签（未保存草稿、keep-tabs 模式）一旦被
    // 重新挂载，也不该在这一刻把连接连回来。
    if (options.markClosedByUser !== false) markConnectionClosedByUser(connectionId);
    const shouldRemoveOneTimeConnection = getConfig(connectionId)?.one_time === true;
    const shouldRetireCredential = options.markClosedByUser !== false && getConfig(connectionId)?.save_password === false;
    if (!shouldRetireCredential && hasSqlServerActivityTraceForConnection(connectionId)) {
      await disposeSqlServerActivityTracesForConnection(connectionId);
      if (!isExpectedConfigCurrent()) return;
    }
    const beforeDisconnect = shouldRetireCredential
      ? async () => {
          await retireSessionCredentialIfPresent(connectionId);
          if (hasSqlServerActivityTraceForConnection(connectionId)) await disposeSqlServerActivityTracesForConnection(connectionId);
        }
      : undefined;
    const disconnectRequest = startDisconnectRequest(connectionId, metadataDrain, options.expectedConfigFingerprint, beforeDisconnect);
    cancelLocalConnectionAttempt(connectionId);

    connectedIds.value.delete(connectionId);
    clearEtcdAccessCapabilities(connectionId);
    clearSidebarStorageCaches(connectionId);
    clearPrimaryVisibleObjectNames(connectionId);
    forgetPagedTreeLists(connectionId);
    clearConnectionIdentifierQuote(connectionId);
    forgetSuccessfulLocalConnectionAttempt(connectionId);
    clearConnectionHealthCheck(connectionId);
    clearConnectionPrewarmState(connectionId);
    const node = findConnectionNode(connectionId);
    if (node) {
      node.isLoading = false;
      node.isExpanded = false;
      node.children = [];
    }
    clearConnectionRootMetadataLoad(connectionId);
    cancelObjectDdlLoadsForConnection(connectionId);
    cancelObjectMetadataLoadsForConnection(connectionId);
    clearMetadataRuntimeCacheForConnection(connectionId);
    // Disconnecting only tears down the live session. Keep the schema snapshot so
    // reconnecting can render databases and table names before the remote refresh.
    clearLoadedChildrenCache(connectionId, { deletePersisted: false });
    if (activeConnectionId.value === connectionId) {
      activeConnectionId.value = null;
    }
    invalidateCompletionCache(connectionId);
    invalidateObjectBrowserRowsCache({ connectionId });
    await invalidateSidebarTableSearchIndexesForConnection(connectionId, { preservePersisted: true });
    if (!isExpectedConfigCurrent()) return;
    const { useQueryStore } = await import("@/stores/queryStore");
    if (!isExpectedConfigCurrent()) return;
    const queryStore = useQueryStore();
    // 断开连接是明确的元数据新鲜度边界：数据标签页保留展示/编辑状态，但
    // 其 tableMeta 不得再被视为 warm cache（issue #6623——reconnect 后重开
    // 同表必须重新拉取结构）。completion/object-browser 缓存上面已清；
    // 这里再走统一 helper，bump 连接代次并清 data-tab freshness。
    invalidateConnectionMetadataLifetime(connectionId);
    if (!options.skipTabHandling) {
      switch (settingsStore.editorSettings.disconnectTabHandlingMode) {
        case "close-tabs":
          queryStore.closeConnectionTabs(connectionId);
          break;
        case "keep-tabs-clear-results":
          queryStore.releaseConnectionTabs(connectionId);
          break;
        case "keep-tabs-keep-results":
          queryStore.rollbackConnectionTransactions(connectionId);
          break;
      }
    }
    if (!isExpectedConfigCurrent()) return;
    // Tab handling is synchronous in memory, but persistence is debounced. Flush
    // the scoped tab state before disconnect returns so a quick reconnect/restart
    // cannot restore tabs that the selected policy already removed.
    await queryStore.flushPendingPersist().catch(() => undefined);
    if (!isExpectedConfigCurrent()) return;
    await disconnectRequest;
    if (isCurrentConnectionStateRevision(connectionId, stateRevision)) {
      clearConnectionError(connectionId);
      void notifyConnectionStateChanged({ connectionId, closedByUser: options.markClosedByUser !== false });
    }
    if (shouldRemoveOneTimeConnection && isCurrentConnectionStateRevision(connectionId, stateRevision)) {
      await removeConnection(connectionId);
    }
  }

  /**
   * "断开并忘记本次密码"：关闭连接池（保留其它已保存连接的凭据），并清除该
   * `save_password === false` 连接本次运行期的会话密码，使下一次连接必须重新输入。
   * 普通关闭已清除凭据时可安全重复；真实 API 错误仍向调用方传播。
   */
  async function disconnectAndForgetConnectionPassword(connectionId: string) {
    await disconnect(connectionId);
    if (getConfig(connectionId)?.save_password !== false) await retireSessionCredentialIfPresent(connectionId);
  }

  async function retirePasswordAfterChange(connectionId: string, expectedConfigFingerprint?: string): Promise<{ status: "retired"; fingerprint: string } | { status: "skipped" }> {
    const originalConfig = getConfig(connectionId);
    if (expectedConfigFingerprint && (!originalConfig || connectionConfigFingerprint(originalConfig) !== expectedConfigFingerprint)) return { status: "skipped" };
    passwordChangeReconnectRequired.set(connectionId, "retiring");
    connections.value = connections.value.map((config) => (config.id === connectionId ? { ...config, password: "", save_password: false } : config));
    const retiredConfigFingerprint = connectionConfigFingerprint(getConfig(connectionId)!);
    const isRetiredConfigCurrent = () => {
      const current = getConfig(connectionId);
      return !expectedConfigFingerprint || (!!current && connectionConfigFingerprint(current) === retiredConfigFingerprint);
    };
    const stopRetirementForChangedConfig = () => {
      if (passwordChangeReconnectRequired.get(connectionId) === "retiring") passwordChangeReconnectRequired.delete(connectionId);
      return { status: "skipped" as const };
    };
    // 改密码后的退役是系统侧断开：用户随后会显式重连，写"用户已关闭"标记只会让
    // 页签界面在重连期间多停一档空态。
    const results = await Promise.allSettled([disconnect(connectionId, { markClosedByUser: false, expectedConfigFingerprint: retiredConfigFingerprint }), persistConnections([getConfig(connectionId)!])]);
    if (!isRetiredConfigCurrent()) return stopRetirementForChangedConfig();
    try {
      const hasCredential = await api.sessionCredentialStatus(connectionId);
      if (!isRetiredConfigCurrent()) return stopRetirementForChangedConfig();
      if (hasCredential) {
        await api.forgetSessionCredential(connectionId);
        if (!isRetiredConfigCurrent()) return stopRetirementForChangedConfig();
      }
      if (results.some((result) => result.status === "rejected")) throw new Error();
      passwordChangeReconnectRequired.set(connectionId, "ready");
      setConnectionError(connectionId, i18n.global.t("userAdmin.passwordChangedReconnect"));
    } catch {
      if (!isRetiredConfigCurrent()) return stopRetirementForChangedConfig();
      setConnectionError(connectionId, i18n.global.t("userAdmin.passwordChangedCleanupFailed"));
      throw new Error(i18n.global.t("userAdmin.passwordChangedCleanupFailed"));
    }
    return { status: "retired", fingerprint: retiredConfigFingerprint };
  }

  async function closeDatabaseConnection(connectionId: string, database: string) {
    if (hasSqlServerActivityTraceForConnection(connectionId, database)) await disposeSqlServerActivityTracesForConnection(connectionId, database);
    cancelObjectDdlLoadsForDatabase(connectionId, database);
    cancelObjectMetadataLoadsForDatabase(connectionId, database);
    await api.closeDatabaseConnection(connectionId, database);
    const quoteKey = identifierQuoteKey(connectionId, database);
    identifierQuotes.value.delete(quoteKey);
    identifierQuoteLoads.delete(quoteKey);
    clearMetadataRuntimeCacheForDatabase(connectionId, database);
    const { useQueryStore } = await import("@/stores/queryStore");
    const queryStore = useQueryStore();
    switch (settingsStore.editorSettings.disconnectTabHandlingMode) {
      case "close-tabs":
        queryStore.closeDatabaseTabs(connectionId, database);
        break;
      case "keep-tabs-clear-results":
        queryStore.releaseDatabaseTabs(connectionId, database);
        break;
      case "keep-tabs-keep-results":
        queryStore.rollbackDatabaseTransactions(connectionId, database);
        break;
    }
    // Keep database-level disconnect consistent with connection-level cleanup:
    // the next restore must observe the post-policy tab set, not the debounced
    // snapshot from before this database was closed.
    await queryStore.flushPendingPersist().catch(() => undefined);
    const node = findDatabaseTreeNode(treeNodes.value, connectionId, database);
    if (node) {
      node.isExpanded = false;
      node.children = [];
      clearLoadedChildrenCache(node.id);
    }
    invalidateCompletionCache(connectionId, database);
    clearSidebarStorageCaches(connectionId, database);
    invalidateObjectBrowserRowsCache({ connectionId, database });
    // 数据库级生命周期边界：与连接级断开一致，数据标签页的元数据 freshness
    // 戳必须作废，重开/刷新时重新拉取结构（issue #6623）。bump 数据库级代次
    // 只影响该库的在途回写与 reload 判定，不影响本连接其它库。
    invalidateConnectionMetadataLifetime(connectionId, database);
  }

  function checkConnectedPool(connectionId: string, revision: number): Promise<boolean> {
    const pending = connectionHealthChecks.get(connectionId);
    if (pending?.revision === revision) return pending.promise;

    const promise = (async () => {
      const healthy = await checkConnectionHealthWithTimeout(connectionId).then(
        () => true,
        () => false,
      );
      // A late probe must not undo an explicit disconnect or a newer reconnect.
      if (!isCurrentConnectionStateRevision(connectionId, revision)) throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
      if (healthy) {
        markConnectionHealthChecked(connectionId);
      } else {
        clearConnectionNodeLoading(connectionId);
        cancelObjectDdlLoadsForConnection(connectionId);
        cancelObjectMetadataLoadsForConnection(connectionId);
        clearMetadataRuntimeCacheForConnection(connectionId);
        connectedIds.value.delete(connectionId);
        clearEtcdAccessCapabilities(connectionId);
        clearPrimaryVisibleObjectNames(connectionId);
        clearConnectionHealthCheck(connectionId);
        // A replacement pool must not reuse metadata from the dead pool (#6623).
        invalidateConnectionMetadataLifetime(connectionId);
      }
      return healthy;
    })().finally(() => {
      if (connectionHealthChecks.get(connectionId)?.promise === promise) connectionHealthChecks.delete(connectionId);
    });
    connectionHealthChecks.set(connectionId, { revision, promise });
    return promise;
  }

  /**
   * 确保连接可用。默认语义是"需要就建连"，用户主动入口（点侧栏连接、按 Run、打开表数据）
   * 保持该语义。
   *
   * `options.skipIfClosedByUser` 供**被动唤醒**使用：页签重新挂载/激活、工具栏与面板预取
   * 下拉选项、插件页签的 silent self-heal。用户刚在侧栏关掉的连接在这里直接抛
   * `CONNECTION_CLOSED_BY_USER_MESSAGE`，让调用方停在"连接已关闭"的空态，而不是把连接
   * 偷偷连回来（这是"关闭连接后连接又自己回来"这类报告的根因）。
   */
  async function ensureConnected(connectionId: string, options: { activate?: boolean; verifyHealth?: boolean; forceReconnect?: boolean; allowPasswordPrompt?: boolean; skipIfClosedByUser?: boolean; passive?: boolean } = {}) {
    if (options.skipIfClosedByUser && isConnectionClosedByUser(connectionId)) throw new Error(CONNECTION_CLOSED_BY_USER_MESSAGE);
    if (passwordChangeReconnectRequired.has(connectionId)) throw new Error(i18n.global.t("userAdmin.passwordChangedReconnect"));
    if (!options.forceReconnect && connectedIds.value.has(connectionId)) {
      // Pure navigation can safely trust the existing connected state. Its
      // destination will perform the real API request, while blocking here on
      // a health probe makes an otherwise local tab switch take up to 5s.
      if (options.verifyHealth === false) return;
      if (hasRecentConnectionHealthCheck(connectionId)) return;
      const stateRevision = connectionStateRevision(connectionId);
      const healthy = await checkConnectedPool(connectionId, stateRevision);
      if (!isCurrentConnectionStateRevision(connectionId, stateRevision)) {
        // Another waiter may already be reconnecting after the shared failure.
        if (healthy || !connectInFlight.has(connectionId)) throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
      }
      if (healthy) return;
      if (options.activate !== false && activeConnectionId.value === connectionId) activeConnectionId.value = null;
    }
    let config = getConfig(connectionId);
    if (!config) {
      await initFromDisk();
      config = getConfig(connectionId);
    }
    if (!config) {
      const error = new Error("Connection config not found");
      recordConnectionError(connectionId, error);
      throw error;
    }
    let expectedConfigFingerprint = connectionConfigFingerprint(config);
    if (getBlockingDisconnectInFlight(connectionId)) await waitForBlockingDisconnectInFlight(connectionId);
    if (passwordChangeReconnectRequired.has(connectionId)) throw new Error(i18n.global.t("userAdmin.passwordChangedReconnect"));
    const existingConnect = connectInFlight.get(connectionId);
    if (existingConnect) {
      await existingConnect;
      if (options.activate !== false) activeConnectionId.value = connectionId;
      return;
    }
    // 被动重连退避：故障后后台路径（面板轮询/自动刷新/页签恢复，调用方显式传 passive）
    // 在窗口内不再发起新的 connectDb。用户手动点击/显式重试永远不经过这里，不会被拦。
    // 第三方安全/零信任客户端会为每次新连接做一次授权检查并弹原生框，这一步把
    // “每个后台 tick 重连一次”收敛成少量失败，而不是一屏弹框。
    if (options.passive && !options.forceReconnect && automaticReconnectCooldownRemainingMs(connectionId) > 0) {
      throw automaticReconnectCooldownError(connectionId);
    }
    const localAttempt = beginLocalConnectionAttempt(connectionId);
    const metadataRevision = connectionStateRevision(connectionId);
    const connectPromise = (async () => {
      let rememberPassword = false;
      // Fast-path the common case (password saved or no password needed) so the
      // in-flight dedup above keeps its exact microtask cadence; only await the
      // interactive prompt when the connection actually needs a typed password.
      if (connectionNeedsPasswordPrompt(config) && (await pluginConnectionPasswordPromptNeeded(config)) && (isConnectionClosedByUser(connectionId) || !(await hasSessionCredential(connectionId)))) {
        if (options.allowPasswordPrompt === false) throw new Error(CONNECTION_PASSWORD_REQUIRED_MESSAGE);
        const prompted = await ensureConnectionPassword(config);
        config = prompted.config;
        rememberPassword = prompted.rememberPassword;
      }
      await beforeConnectHandler?.(config);
      if (config.db_type === "sqlserver") {
        await ensureSqlServerLegacyCompatibilityComponentInstalled(config);
      }
      ensureLocalConnectionAttemptActive(connectionId, localAttempt);
      const connection = await connectDbWithPasswordRetry(config, localAttempt, rememberPassword);
      config = connection.config;
      rememberPassword = connection.overrideRememberPassword ? connection.rememberPassword : rememberPassword || connection.rememberPassword;
      const id = connection.id;
      const isCurrentMetadata = () => isCurrentConnectionStateRevision(connectionId, metadataRevision) && (isCurrentLocalConnectionAttempt(connectionId, localAttempt) || (successfulLocalConnectionAttempts.get(connectionId) === localAttempt && connectedIds.value.has(connectionId)));
      await ensureLocalConnectionAttemptActiveAfterConnectResult(connectionId, localAttempt, id);
      await syncMongoLegacyDriverFallback(connectionId, config);
      await ensureLocalConnectionAttemptActiveAfterConnectResult(connectionId, localAttempt, id);
      expectedConfigFingerprint = applyOracleConnectMode(connectionId, connection.oracleConnectVariant, expectedConfigFingerprint);
      const refreshMetadataBeforeReady = config.db_type === "kingbase" || (config.db_type === "gaussdb" && gaussdbConnectionMode(config) === "dws");
      if (config.db_type !== "plugin" && refreshMetadataBeforeReady) {
        // Refresh mode/version before reconnect completion, never infer mode from version.
        await refreshConnectedDatabaseInfo(connectionId, config, expectedConfigFingerprint, isCurrentMetadata);
        await ensureLocalConnectionAttemptActiveAfterConnectResult(connectionId, localAttempt, id);
      }
      markConnectionConnected(connectionId);
      // 任何路径真的连上之后，"用户已关闭"标记就不能再拦后续的被动唤醒。
      clearConnectionClosedByUser(connectionId);
      if (config.db_type !== "plugin") {
        await refreshConnectionIdentifierQuote(connectionId, config);
        ensureLocalConnectionAttemptActive(connectionId, localAttempt);
        void refreshConnectionDatabaseModes(connectionId, config);
      }
      markSuccessfulLocalConnectionAttempt(connectionId, localAttempt);
      markConnectionHealthChecked(connectionId);
      clearConnectionError(connectionId);
      let metadataConfigFingerprint = expectedConfigFingerprint;
      try {
        metadataConfigFingerprint = (await persistRememberedConnectionPassword(config, rememberPassword, expectedConfigFingerprint, localAttempt)) ?? expectedConfigFingerprint;
      } catch (error) {
        if (isCurrentLocalConnectionAttempt(connectionId, localAttempt)) setConnectionError(connectionId, i18n.global.t("connection.rememberPasswordSaveFailed", { message: connectionErrorMessage(error) }), true);
      }
      ensureLocalConnectionAttemptActive(connectionId, localAttempt);
      if (config.db_type !== "plugin" && !refreshMetadataBeforeReady) void refreshConnectedDatabaseInfo(connectionId, config, metadataConfigFingerprint, isCurrentMetadata);
    })();
    connectInFlight.set(connectionId, connectPromise);
    try {
      await connectPromise;
      clearAutomaticReconnectCooldown(connectionId);
      ensureLocalConnectionAttemptActive(connectionId, localAttempt);
      if (options.activate !== false) activeConnectionId.value = connectionId;
      scheduleRelationalNavigationInitialization(connectionId);
    } catch (e) {
      if (isCancelledLocalConnectionAttempt(connectionId, localAttempt)) {
        throw new Error(CONNECTION_ATTEMPT_CANCELLED_MESSAGE);
      }
      if (isCancelledConnectionAttempt(e)) {
        if (isCurrentLocalConnectionAttempt(connectionId, localAttempt)) clearConnectionError(connectionId);
        throw e;
      }
      if (isSupersededConnectionAttempt(e) && connectedIds.value.has(connectionId)) {
        return;
      }
      // 后台搜索触发的重连失败只留一行提示，避免把完整驱动错误（如旧版 SQL Server 的 TLS 提示）
      // 记到连接节点上，也避免搜索每轮都重复报同一个错。
      if (isSidebarSearchLoad(connectionId) && !isSupersededConnectionAttempt(e)) recordSidebarSearchConnectionFailure(connectionId, e);
      else recordConnectionError(connectionId, e);
      // 只有后台/被动路径的失败才计入退避；用户主动发起的失败不惩罚后续用户操作。
      if (options.passive && !isSupersededConnectionAttempt(e)) noteAutomaticReconnectFailure(connectionId, e);
      clearConnectionNodeLoading(connectionId);
      throw e;
    } finally {
      if (connectInFlight.get(connectionId) === connectPromise) {
        connectInFlight.delete(connectionId);
      }
      finishLocalConnectionAttempt(connectionId, localAttempt);
    }
  }

  async function canReconnectPluginConnectionWithoutPrompt(config: ConnectionConfig): Promise<boolean> {
    if (!connectionNeedsPasswordPrompt(config)) return true;
    if (!(await pluginConnectionPasswordPromptNeeded(config))) return true;
    return hasSessionCredential(config.id);
  }

  async function reconnectPluginConnectionAfterConfigUpdate(config: ConnectionConfig): Promise<void> {
    if (!(await canReconnectPluginConnectionWithoutPrompt(config))) {
      try {
        await startDisconnectRequest(config.id);
        setConnectionError(config.id, PLUGIN_CONFIG_RECONNECT_PASSWORD_MESSAGE);
      } catch (error) {
        setConnectionError(config.id, `Plugin settings were saved, but DBX could not disconnect the stale plugin connection: ${connectionErrorMessage(error)}. Reconnect manually to apply the new settings.`);
      }
      return;
    }

    try {
      await ensureConnected(config.id, { activate: false, forceReconnect: true, allowPasswordPrompt: false });
    } catch (error) {
      connectedIds.value.delete(config.id);
      setConnectionError(config.id, `Plugin settings were saved, but automatic reconnection failed: ${connectionErrorMessage(error)}`);
    }
  }

  /**
   * Re-push an already-open plugin connection's config (credentials included)
   * to its sidecar through the same connection/connect path used when opening
   * from the sidebar. A plugin iframe reload can leave the sidecar's in-memory
   * connection registry empty while the host still considers the connection
   * open, and ensureConnected()'s health fast-path would not heal that. Silent
   * no-op when the connection is not open, is not plugin-backed, or its
   * credentials are no longer available (save_password=false without a live
   * session credential): the plugin then keeps its existing "reopen from the
   * sidebar" guidance instead of triggering an interactive prompt from a
   * background re-init.
   */
  async function repushPluginConnection(connectionId: string, options: { ignoreRecentHealthCheck?: boolean } = {}): Promise<boolean> {
    const config = getConfig(connectionId);
    if (!config || config.db_type !== "plugin" || !connectedIds.value.has(connectionId)) return false;
    // A successful connect/health probe within the TTL means the sidebar open
    // (or a fresh restore connect) pushed the config moments ago and the
    // sidecar registry cannot plausibly be empty yet — skipping here keeps the
    // first open from paying a redundant disconnect+connect cycle on the
    // plugin's first `ready`. The 2s in-memory TTL dies with the frontend, so
    // every realistic reload path still re-pushes. The restore path overrides
    // the skip: the SPA's boot restore can mark a connection healthy without
    // ever delivering credentials to the sidecar, so trusting the TTL there
    // strands the plugin with an empty registry (dbx-plugin-ssh#144).
    if (!options.ignoreRecentHealthCheck && hasRecentConnectionHealthCheck(connectionId)) return false;
    if (!(await canReconnectPluginConnectionWithoutPrompt(config))) return false;
    await ensureConnected(connectionId, { activate: false, forceReconnect: true, allowPasswordPrompt: false });
    return true;
  }

  /**
   * Explicit, user-triggered reconnect of a plugin connection (the plugin's own
   * "reconnect" button). Unlike repushPluginConnection — the silent background
   * heal — this runs the full connect flow and MAY show the interactive
   * password prompt, which is appropriate for a deliberate user action.
   */
  async function reopenPluginConnection(connectionId: string, pluginId: string): Promise<void> {
    const config = getConfig(connectionId);
    if (!config) throw new Error("Connection config not found");
    if (config.db_type !== "plugin") throw new Error("Connection is not plugin-backed");
    if (config.plugin_id !== pluginId) throw new Error("Connection is owned by another plugin");
    await ensureConnected(connectionId, { activate: false, forceReconnect: true });
  }

  function setBeforeConnectHandler(handler: BeforeConnectHandler | null) {
    beforeConnectHandler = handler;
  }

  function sidebarDatabaseStorageRequestKey(connectionId: string, databases: readonly string[]): string {
    return `${connectionId}\0${[...databases].sort().join("\0")}`;
  }

  function sidebarDatabaseStorageCacheScope(connectionId: string, databases: readonly string[]): MetadataScopeInput {
    return { kind: "sidebar-database-storage", connectionId, extra: { databases: [...databases].sort() } };
  }

  function sidebarTableStorageCacheScope(scope: SidebarTableStorageScope): MetadataScopeInput {
    return { kind: "sidebar-table-storage", connectionId: scope.connectionId, database: scope.database, schema: scope.schema };
  }

  function clearSidebarStorageCaches(connectionId: string, database?: string) {
    if (database === undefined) sidebarDatabaseStorageCache.invalidate({ connectionId });
    sidebarTableStorageCache.invalidate(database === undefined ? { connectionId } : { connectionId, database });
    const connectionPrefix = `${connectionId}\0`;
    if (database === undefined) {
      for (const key of sidebarDatabaseStorageInFlight.keys()) {
        if (key.startsWith(connectionPrefix)) sidebarDatabaseStorageInFlight.delete(key);
      }
    }
    const tablePrefix = database === undefined ? connectionPrefix : `${connectionId}\0${database}\0`;
    for (const key of sidebarTableStorageInFlight.keys()) {
      if (key.startsWith(tablePrefix)) sidebarTableStorageInFlight.delete(key);
    }
  }

  function showsSidebarStorage(connectionId: string) {
    const mode = sidebarNavigationSettings(settingsStore.editorSettings, connectionId).sidebarObjectInfoMode;
    return mode === "size" || mode === "comment-and-size";
  }

  async function loadSidebarDatabaseStorage(connectionId: string, options?: { force?: boolean }): Promise<void> {
    if (!showsSidebarStorage(connectionId) || !connectedIds.value.has(connectionId)) return;
    if (!supportsSidebarDatabaseStorage(getConfig(connectionId))) return;
    const connectionNode = findConnectionNode(connectionId);
    const databases = sidebarDatabaseNames(connectionNode?.children);
    if (!databases.length) return;

    const requestKey = sidebarDatabaseStorageRequestKey(connectionId, databases);
    const cacheScope = sidebarDatabaseStorageCacheScope(connectionId, databases);
    const cached = sidebarDatabaseStorageCache.get(cacheScope);
    if (!options?.force && cached) {
      applySidebarDatabaseStorage(connectionNode?.children, cached.value);
      return;
    }

    let request = sidebarDatabaseStorageInFlight.get(requestKey);
    if (!request) {
      request = api.listDatabaseStorage(connectionId, databases);
      sidebarDatabaseStorageInFlight.set(requestKey, request);
    }
    try {
      const storage = await request;
      if (sidebarDatabaseStorageInFlight.get(requestKey) !== request || !connectedIds.value.has(connectionId)) return;
      sidebarDatabaseStorageCache.set(cacheScope, storage);
      const currentNode = findConnectionNode(connectionId);
      const currentNames = sidebarDatabaseNames(currentNode?.children);
      if (sidebarDatabaseStorageRequestKey(connectionId, currentNames) === requestKey) {
        applySidebarDatabaseStorage(currentNode?.children, storage);
      }
    } catch (error) {
      console.debug("[DBX][sidebar-database-storage:unavailable]", { connectionId, error });
    } finally {
      if (sidebarDatabaseStorageInFlight.get(requestKey) === request) {
        sidebarDatabaseStorageInFlight.delete(requestKey);
      }
    }
  }

  function sidebarTableStorageRequestKey(scope: SidebarTableStorageScope): string {
    return `${scope.connectionId}\0${scope.database}\0${scope.schema}`;
  }

  async function loadSidebarTableStorage(scope: SidebarTableStorageScope, options?: { force?: boolean }): Promise<void> {
    if (!showsSidebarStorage(scope.connectionId) || !connectedIds.value.has(scope.connectionId)) return;
    if (!supportsSidebarTableStorage(getConfig(scope.connectionId))) return;
    const requestKey = sidebarTableStorageRequestKey(scope);
    const cacheScope = sidebarTableStorageCacheScope(scope);
    const cached = sidebarTableStorageCache.get(cacheScope);
    if (!options?.force && cached) {
      applySidebarTableStorage(treeNodes.value, scope, cached.value);
      return;
    }

    let request = options?.force ? undefined : sidebarTableStorageInFlight.get(requestKey);
    if (!request) {
      request = api.listObjectStatistics(scope.connectionId, scope.database, scope.schema);
      sidebarTableStorageInFlight.set(requestKey, request);
    }
    try {
      const statistics = await request;
      if (sidebarTableStorageInFlight.get(requestKey) !== request || !connectedIds.value.has(scope.connectionId)) return;
      sidebarTableStorageCache.set(cacheScope, statistics);
      applySidebarTableStorage(treeNodes.value, scope, statistics);
    } catch (error) {
      console.debug("[DBX][sidebar-table-storage:unavailable]", { ...scope, error });
    } finally {
      if (sidebarTableStorageInFlight.get(requestKey) === request) {
        sidebarTableStorageInFlight.delete(requestKey);
      }
    }
  }

  const sidebarDatabaseStorageScope = computed(() => {
    return [...connectedIds.value]
      .filter(showsSidebarStorage)
      .filter((connectionId) => supportsSidebarDatabaseStorage(getConfig(connectionId)))
      .filter((connectionId) => findConnectionNode(connectionId)?.isExpanded)
      .map((connectionId) => sidebarDatabaseStorageRequestKey(connectionId, sidebarDatabaseNames(findConnectionNode(connectionId)?.children)))
      .sort()
      .join("\n");
  });

  watch(
    sidebarDatabaseStorageScope,
    () => {
      for (const connectionId of connectedIds.value) {
        if (findConnectionNode(connectionId)?.isExpanded) void loadSidebarDatabaseStorage(connectionId);
      }
    },
    { flush: "post" },
  );

  async function loadXuguTablespaces(node: TreeNode, options?: LoadTreeOptions) {
    if (node.type !== "group-tablespaces" || !node.connectionId) return;
    const connectionId = node.connectionId;
    const config = getConfig(connectionId);
    if (effectiveDatabaseTypeForConnection(config) !== "xugu") return;
    return runTreeMetadataLoad(
      {
        kind: "xugu-tablespaces",
        connectionId,
        database: node.database || undefined,
        driverProfile: metadataDriverProfile(config),
      },
      async () => {
        let load = beginTreeNodeLoad(node);
        try {
          await ensureConnected(connectionId);
          load = reclaimTreeNodeLoad(load, node);
          if (useCachedChildren(node, options, load)) return;
          const tablespaces = await withMetadataLoadTimeout(connectionId, api.listXuguTablespaces(connectionId, node.database || undefined), "Xugu tablespaces");
          const targetNode = treeNodeLoadTarget(load);
          if (!targetNode) return;
          const children = buildXuguTablespaceChildren(targetNode, tablespaces);
          setChildren(targetNode, children);
          targetNode.objectCount = children.length;
          targetNode.isExpanded = true;
        } catch (error) {
          // Storage metadata is an optional, read-only enhancement. A user
          // without SYS_* view access should see an empty group rather than a
          // connection-level RPC error that blocks the rest of the tree.
          console.debug("[DBX][xugu-tablespaces:unavailable]", { connectionId, error });
          const targetNode = treeNodeLoadTarget(load);
          if (targetNode) {
            setChildren(targetNode, []);
            targetNode.objectCount = 0;
            targetNode.isExpanded = true;
          }
        } finally {
          finishTreeNodeLoad(load);
        }
      },
      options,
    );
  }

  async function loadDatabases(connectionId: string, options?: LoadTreeOptions) {
    if (options?.force && !options.background && !options.visibilityOnly) {
      // Single-database engines keep their schemas under the connection root, so
      // creating or dropping one lands here instead of loadSchemas. A forced
      // database reload is therefore also a "schema set changed" signal and must
      // drop the same caches (#14582); invalidateCompletionCache drops the
      // schema picker cache with them.
      invalidateCompletionCache(connectionId);
    }
    const configForScope = getConfig(connectionId);
    const searchFilter = activeTreeLoadSearchFilter(options);
    const needsSchemaMigration = configForScope && (connectionUsesVisibleSchemaFilter(configForScope) || configForScope.db_type === "duckdb") && needsPersistentSchemaMigration(configForScope, configForScope.db_type === "duckdb" ? "main" : configForScope.database || "");
    if (!needsSchemaMigration && !options?.force && !options?.connectedOnly && !searchFilter) {
      const cacheHit = await hydrateConnectionRootFromCache(connectionId, configForScope);
      if (cacheHit) {
        // Render the last known metadata immediately; network validation and refresh
        // continue in the background so opening a connection never waits on them.
        void loadDatabases(connectionId, { ...options, force: true }).catch(() => undefined);
        return;
      }
    }
    return runTreeMetadataLoad(
      {
        kind: "connection-databases",
        connectionId,
        driverProfile: metadataDriverProfile(configForScope),
      },
      async () => {
        const node = findConnectionNode(connectionId);
        if (!node) return;
        let load = beginTreeNodeLoad(node);
        try {
          if (options?.connectedOnly) {
            if (!connectedIds.value.has(connectionId)) return;
          } else {
            await ensureConnected(connectionId);
            load = reclaimTreeNodeLoad(load, node);
          }
          const config = getConfig(connectionId);
          if (!needsSchemaMigration && useCachedChildren(node, options, load)) {
            scheduleMissingPrimaryVisibleObjectNamesRefresh(connectionId, config, options);
            return;
          }

          relationalNavigationDiscovery.delete(node.id);

          if (config?.db_type === "duckdb") {
            const cacheKey = () => connectionRootCacheKey(connectionId, getConfig(connectionId) ?? config)!;
            if (!needsSchemaMigration && !options?.force) {
              const cached = await loadPersistedTreeChildren(node, cacheKey(), load, { freshOnly: options?.background, background: options?.background });
              if (cached.hit) {
                if (cached.isStale) refreshStaleTreeNode(node);
                else scheduleMissingPrimaryVisibleObjectNamesRefresh(connectionId, config, options);
                return;
              }
            }
            const [databases, selection] = await Promise.all([withMetadataLoadTimeout(connectionId, api.listDatabases(connectionId), "databases"), readVisibleSchemaSelection(connectionId, "main", options?.force === true && !options.background && !options.visibilityOnly, options?.background)]);
            const schemas = selection.visibleNames;
            setDatabaseCompatibilityModesFromDatabases(connectionId, databases);
            const databaseNames = databases.map((database) => database.name);
            const visibleNames = filterDatabaseNamesForConnection(databaseNames, config);
            const visibleNameSet = new Set(visibleNames);
            const visibleDatabases = databases.filter((database) => visibleNameSet.has(database.name));
            const visibleSchemas = visibleNameSet.has("main") ? schemas : [];
            const children = withSavedSqlRoot(connectionId, buildDuckDbConnectionTreeNodes(connectionId, visibleDatabases, visibleSchemas), node);
            if (isSidebarSearchQueryChanged(options)) return;
            const targetNode = treeNodeLoadTarget(load);
            if (!targetNode) return;
            pruneDatabaseVGroups({ connectionId, objectType: "databases" }, databaseNames);
            recordPrimaryVisibleObjectNames(connectionId, databaseNames);
            setChildren(targetNode, children, { trustEmptyConnectionChildren: databaseNames.length > 0 && visibleNames.length === 0 });
            await savePersistedConnectionTreeChildren(cacheKey(), targetNode.children || children);
          } else if (config && connectionUsesVisibleSchemaFilter(config)) {
            const effectiveDb = config.database || "";
            const cacheKey = () => connectionRootCacheKey(connectionId, getConfig(connectionId) ?? config)!;
            if (!needsSchemaMigration && !options?.force) {
              const cached = await loadPersistedTreeChildren(node, cacheKey(), load, { freshOnly: options?.background, background: options?.background });
              if (cached.hit) {
                if (cached.isStale) refreshStaleTreeNode(node);
                else scheduleMissingPrimaryVisibleObjectNamesRefresh(connectionId, config, options);
                return;
              }
            }
            const { names: schemas, visibleNames: visibleSchemas } = await readVisibleSchemaSelection(connectionId, effectiveDb, options?.force === true && !options.background && !options.visibilityOnly, options?.background);
            if (!treeNodeLoadTarget(load)) return;
            if (effectiveDatabaseTypeForConnection(config) === "oracle") await readRelationalNavigationDefault({ connectionId, kind: "schema" });
            if (!treeNodeLoadTarget(load)) return;
            const schemaNodes: TreeNode[] = sortSidebarNames(visibleSchemas).map((s) => ({
              id: `${connectionId}:${s}:${s}`,
              label: s,
              type: "schema" as const,
              connectionId,
              database: s,
              schema: s,
              isExpanded: false,
              children: [],
            }));
            if (isSidebarSearchQueryChanged(options)) return;
            const targetNode = treeNodeLoadTarget(load);
            if (!targetNode) return;
            recordPrimaryVisibleObjectNames(connectionId, schemas);
            setChildren(targetNode, withSavedSqlRoot(connectionId, pageTreeChildren(targetNode, schemaNodes), targetNode), { trustEmptyConnectionChildren: schemas.length > 0 && visibleSchemas.length === 0 });
            await savePersistedConnectionTreeChildren(cacheKey(), targetNode.children || schemaNodes);
          } else {
            // Doris / StarRocks multi-catalog: when external catalogs exist,
            // render a catalog grouping layer (catalog → database → tables).
            // When only `internal` is present, fall through to the flat database
            // list (no regression for single-catalog deployments).
            let dorisCatalogs: CatalogInfo[] | null = null;
            if (connectionIsDorisFamilyCatalogCapable(config)) {
              dorisCatalogs = await withMetadataLoadTimeout(connectionId, api.listDorisCatalogs(connectionId), "catalogs").catch((error: unknown) => {
                recordMetadataLoadError(connectionId, error, load);
                return null;
              });
            }
            if (dorisCatalogs && shouldShowDorisCatalogTree(dorisCatalogs)) {
              const cacheKey = schemaCacheKey(connectionId, "doris-catalogs");
              if (!options?.force) {
                const cached = await loadPersistedTreeChildren(node, cacheKey, load, { freshOnly: options?.background, background: options?.background });
                if (cached.hit) {
                  if (cached.isStale) refreshStaleTreeNode(node);
                  return;
                }
              }
              const catalogNodes: TreeNode[] = dorisCatalogs.map((catalog) => ({
                id: dorisCatalogId(connectionId, catalog.name),
                label: catalog.name,
                type: "doris-catalog" as const,
                connectionId,
                catalog: catalog.name,
                catalogType: catalog.catalog_type,
                comment: catalog.comment ?? null,
                isExpanded: false,
                children: [],
              }));
              const children = withSavedSqlRoot(connectionId, catalogNodes, node);
              if (isSidebarSearchQueryChanged(options)) return;
              const targetNode = treeNodeLoadTarget(load);
              if (!targetNode) return;
              setChildren(targetNode, children);
              await savePersistedConnectionTreeChildren(cacheKey, targetNode.children || children);
            } else {
              // v4 persists per-database compatibilityMode for openGauss A-mode
              // features and keys the "show system databases" flag so toggling it
              // re-fetches instead of replaying the filtered cache.
              const cacheKey = schemaCacheKey(connectionId, "databases-v4", config?.show_system_schemas === true ? "show-system" : "hide-system");
              if (!options?.force) {
                const cached = await loadPersistedTreeChildren(node, cacheKey, load, { freshOnly: options?.background, background: options?.background });
                if (cached.hit) {
                  if (cached.isStale) refreshStaleTreeNode(node);
                  else scheduleMissingPrimaryVisibleObjectNamesRefresh(connectionId, config, options);
                  await expandCatalogLessJdbcDefaultDatabase(treeNodeLoadTarget(load), config);
                  return;
                }
              }
              const databases = await withMetadataLoadTimeout(connectionId, api.listDatabases(connectionId), "databases");
              setDatabaseCompatibilityModesFromDatabases(connectionId, databases);
              const visibleNames = filterDatabaseNamesForConnection(
                databases.map((database) => database.name),
                config,
              );
              const visibleNameSet = new Set(visibleNames);
              const visibleDatabases = databases.filter((database) => visibleNameSet.has(database.name));
              const effectiveDbType = effectiveDatabaseTypeForConnection(config);
              const allDatabaseNodes = buildDatabaseTreeNodes(connectionId, visibleDatabases, {
                includeDefaultWhenEmpty: usesTreeSchemaMode(effectiveDbType) || shouldIncludeDefaultDatabaseNode(config, visibleDatabases),
                // Cloud Spanner reports the full resource path as the database
                // name; show only the database id so the sidebar stays readable.
                displayLabel: effectiveDbType === "spanner" ? spannerDisplayDatabase : undefined,
              });
              // Mount one page of a huge list (ProxySQL can front tens of thousands
              // of schemas); the rest waits in pagedTreeLists for "load more" and
              // sidebar search.
              const databaseNodes = pageTreeChildren(node, allDatabaseNodes);
              if (config?.db_type === "sqlserver") {
                const linkedServers = await withMetadataLoadTimeout(connectionId, api.listSqlServerLinkedServers(connectionId), "linked servers").catch(() => []);
                const linkedDatabase = sqlServerLinkedRuntimeDatabase(config);
                databaseNodes.push({
                  ...sqlServerLinkedRootNode(connectionId, linkedDatabase),
                  children: linkedServers.map((server) => ({
                    id: sqlServerLinkedServerId(connectionId, server.name),
                    label: server.name,
                    type: "linked-server",
                    connectionId,
                    database: linkedDatabase,
                    linkedServer: server.name,
                    comment: [server.product, server.provider, server.data_source].filter(Boolean).join(" / ") || null,
                    isExpanded: false,
                    children: [],
                  })),
                });
                if (linkedServers.length > 0) loadedTreeNodeChildrenIds.value.add(sqlServerLinkedRootId(connectionId));
              }
              const children = withSavedSqlRoot(connectionId, databaseNodes, node);
              if (isSidebarSearchQueryChanged(options)) return;
              const targetNode = treeNodeLoadTarget(load);
              if (!targetNode) return;
              pruneDatabaseVGroups(
                { connectionId, objectType: "databases" },
                databases.map((database) => database.name),
              );
              recordPrimaryVisibleObjectNames(
                connectionId,
                databases.map((database) => database.name),
              );
              setChildren(targetNode, children, { trustEmptyConnectionChildren: databases.length > 0 && visibleNames.length === 0 });
              await savePersistedConnectionTreeChildren(cacheKey, targetNode.children || children);
              if (!options?.background) await expandCatalogLessJdbcDefaultDatabase(treeNodeLoadTarget(load), config);
            }
          }
          const liveNode = treeNodeLoadTarget(load);
          if (liveNode) {
            if (!options?.background) liveNode.isExpanded = true;
            await markRelationalNavigationDiscovered(liveNode);
          }
          if (options?.force && !options.background) void loadSidebarDatabaseStorage(connectionId, { force: true });
        } catch (e) {
          if (isSupersededConnectionAttempt(e) && !treeNodeLoadTarget(load)) return;
          recordMetadataLoadError(connectionId, e, load);
          throw e;
        } finally {
          finishTreeNodeLoad(load);
          if (relationalNavigationPendingInitialization.delete(connectionId))
            queueMicrotask(() => {
              void initializeRelationalNavigation(connectionId).catch(() => undefined);
            });
        }
      },
      options,
    );
  }

  async function loadConnectedConnectionRootForSidebarSearch(connectionId: string, options?: { sidebarSearch?: boolean }): Promise<void> {
    if (options?.sidebarSearch) {
      return withSidebarSearchLoad(connectionId, () => loadConnectedConnectionRootForSidebarSearch(connectionId, { ...options, sidebarSearch: false }));
    }
    if (!connectedIds.value.has(connectionId)) return;
    const config = getConfig(connectionId);
    if (!config || ["redis", "etcd", "zookeeper", "consul", "mongodb", "dynamodb", "elasticsearch", "easysearch", "meilisearch", "solr", "couchdb", "milvus", "qdrant", "weaviate", "chromadb", "mq", "nacos", "salesforce"].includes(config.db_type)) return;
    const node = findConnectionNode(connectionId);
    if (!node || node.type !== "connection" || hasConnectionMetadataChildren(node.children)) return;
    const scope = { kind: "connection-databases" as const, connectionId, driverProfile: metadataDriverProfile(config) };
    const inFlight = metadataLoadCoordinator.inFlightPromise<void>(scope);
    if (inFlight) {
      await inFlight;
      return;
    }
    if (node.isLoading) return;

    const wasExpanded = !!node.isExpanded;
    const load = beginTreeNodeLoad(node);
    try {
      await loadDatabases(connectionId, { connectedOnly: true });
    } finally {
      const liveNode = treeNodeInSidebarTree(node);
      if (liveNode) liveNode.isExpanded = wasExpanded;
      finishTreeNodeLoad(load);
    }
  }

  async function loadRedisDatabases(connectionId: string, options?: { showAll?: boolean }) {
    const node = findConnectionNode(connectionId);
    return runConnectionTreeMetadataLoad(connectionId, node, async (load) => {
      const dbs = await withMetadataLoadTimeout(connectionId, api.redisListDatabases(connectionId), "Redis databases");
      const config = getConfig(connectionId);
      const visibleNames = filterVisibleDatabaseNames(
        dbs.map((db) => String(db.db)),
        config?.visible_databases,
      );
      const visibleNameSet = new Set(visibleNames);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      recordPrimaryVisibleObjectNames(
        connectionId,
        dbs.map((db) => String(db.db)),
      );
      const databaseNodes: TreeNode[] = dbs
        .filter((db) => visibleNameSet.has(String(db.db)))
        .map((db) => ({
          id: `${connectionId}:db${db.db}`,
          label: redisDatabaseLabel(db.db, config?.redis_database_aliases, db.keys),
          type: "redis-db" as const,
          connectionId,
          database: String(db.db),
          loadedKeyCount: 0,
          totalKeyCount: db.keys,
          isExpanded: false,
          children: [],
        }));
      // #1236: a `databases` count in the low hundreds is rare but not unheard
      // of, and dumping every one of them into the sidebar at once is the
      // reported pain point. Cap the initial render and let a "load more" node
      // reveal the rest on demand, unless the user explicitly asked to see all.
      const { visible, hasMore } = options?.showAll ? { visible: databaseNodes, hasMore: false } : limitRedisDatabaseList(databaseNodes, useSettingsStore().editorSettings.redisDatabaseDisplayLimit);
      setChildren(targetNode, withSavedSqlRoot(connectionId, hasMore ? [...visible, buildLoadMoreNode(targetNode, visible.length, databaseNodes.length - visible.length)] : visible, targetNode));
      targetNode.isExpanded = true;
    });
  }

  async function loadEtcdRoot(connectionId: string) {
    const node = findConnectionNode(connectionId);
    return runConnectionTreeMetadataLoad(connectionId, node, async (load) => {
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      const etcdAccess = await ensureEtcdAccessCapabilities(connectionId, { force: true, verifyHealth: false });
      const children: TreeNode[] = [
        {
          id: `${connectionId}:etcd`,
          label: kvRootNodeLabel("etcd"),
          type: "etcd-root" as const,
          connectionId,
          database: "",
          isExpanded: false,
          children: [],
        },
      ];
      if (etcdAccess.admin) {
        children.push(
          {
            id: `${connectionId}:etcd-access-control`,
            label: "用户和角色",
            type: "etcd-access-control" as const,
            connectionId,
            database: "",
            isExpanded: false,
            children: [],
          },
          {
            id: `${connectionId}:etcd-dashboard`,
            label: "服务仪表盘",
            type: "etcd-dashboard" as const,
            connectionId,
            database: "",
            isExpanded: false,
            children: [],
          },
        );
      }
      setChildren(targetNode, withSavedSqlRoot(connectionId, children, targetNode));
      targetNode.isExpanded = true;
    });
  }

  async function loadZooKeeperRoot(connectionId: string) {
    const node = findConnectionNode(connectionId);
    return runConnectionTreeMetadataLoad(connectionId, node, async (load) => {
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setChildren(
        targetNode,
        withSavedSqlRoot(
          connectionId,
          [
            {
              id: `${connectionId}:zookeeper`,
              label: kvRootNodeLabel("zookeeper"),
              type: "zookeeper-root" as const,
              connectionId,
              database: "",
              isExpanded: false,
              children: [],
            },
          ],
          targetNode,
        ),
      );
      targetNode.isExpanded = true;
    });
  }

  async function loadConsulRoot(connectionId: string) {
    const node = findConnectionNode(connectionId);
    return runConnectionTreeMetadataLoad(connectionId, node, async (load) => {
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setChildren(
        targetNode,
        withSavedSqlRoot(
          connectionId,
          [
            {
              id: `${connectionId}:consul`,
              label: kvRootNodeLabel("consul"),
              type: "consul-root" as const,
              connectionId,
              database: "",
              isExpanded: false,
              children: [],
            },
            {
              id: `${connectionId}:consul-overview`,
              label: i18n.global.t("consul.ui.overview"),
              type: "consul-overview" as const,
              connectionId,
              database: "",
              isExpanded: false,
              children: [],
            },
          ],
          targetNode,
        ),
      );
      targetNode.isExpanded = true;
    });
  }

  async function loadMqttTopics(connectionId: string) {
    const node = findConnectionNode(connectionId);
    if (!node) return;

    node.isLoading = true;
    try {
      await ensureConnected(connectionId);
      // MQTT subscription state belongs to the console. The global sidebar only
      // exposes a single navigation entry and must not keep a second topic tree.
      const consoleNode: TreeNode = {
        id: `${connectionId}:mqtt-topic:__console__`,
        label: "connection.mqttConsoleTitle",
        type: "mqtt-topic" as const,
        connectionId,
        children: [],
        isExpanded: false,
      };
      setChildren(node, [consoleNode]);
      node.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e);
      throw e;
    } finally {
      node.isLoading = false;
    }
  }

  async function loadMqTenants(connectionId: string, options?: LoadTreeOptions) {
    const node = findConnectionNode(connectionId);
    return runConnectionTreeMetadataLoad(connectionId, node, async (load) => {
      if (useCachedChildren(node!, options, load)) return;

      const config = getConfig(connectionId);
      if (isFlatMqConnection(config)) {
        // Kafka/RocketMQ have no tenant/namespace concept; RabbitMQ pins a synthetic
        // tenant and exposes virtual hosts as namespaces inside the console. Create a
        // synthetic child that opens the MQ admin console directly when clicked.
        const mqTenant = resolveMqSystemKindFromConnection(config) === "rabbitmq" ? RABBITMQ_MQ_TENANT : "_flat_mq";
        const targetNode = treeNodeLoadTarget(load);
        if (!targetNode) return;
        setChildren(targetNode, [
          {
            id: schemaCacheKey(connectionId, "mq-tenant", mqTenant),
            label: "Topics",
            type: "mq-tenant" as const,
            connectionId,
            mqTenant,
            mqInitialTab: "topics",
          },
        ]);
      } else {
        const tenants = await withMetadataLoadTimeout(connectionId, api.mqListTenants(connectionId), "message queue tenants");
        const tenantNames = sortSidebarNames(tenants.map((tenant) => tenant.name).filter((name) => !!name.trim()));
        const targetNode = treeNodeLoadTarget(load);
        if (!targetNode) return;
        setChildren(
          targetNode,
          tenantNames.map((tenant) => ({
            id: schemaCacheKey(connectionId, "mq-tenant", tenant),
            label: tenant,
            type: "mq-tenant" as const,
            connectionId,
            mqTenant: tenant,
          })),
        );
      }
      const liveNode = treeNodeLoadTarget(load);
      if (liveNode) liveNode.isExpanded = true;
    });
  }

  async function loadNacosNamespaces(connectionId: string, options?: LoadTreeOptions) {
    const node = findConnectionNode(connectionId);
    return runConnectionTreeMetadataLoad(connectionId, node, async (load) => {
      if (useCachedChildren(node!, options, load)) return;

      const sidebarSnapshot = await api.nacosSidebarSnapshot(connectionId);
      const namespaces = normalizeNacosNamespacesForDisplay(sidebarSnapshot.namespaces);
      const visibleNamespaces = filterNacosNamespacesForSidebar(namespaces, getConfig(connectionId)?.visible_databases);
      const sorted = [...visibleNamespaces].sort((left, right) => {
        const leftLabel = left.namespaceShowName || left.namespace || "public";
        const rightLabel = right.namespaceShowName || right.namespace || "public";
        return leftLabel.localeCompare(rightLabel);
      });
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      recordPrimaryVisibleObjectNames(
        connectionId,
        namespaces.map((namespace) => namespace.namespace),
      );
      const children: TreeNode[] = sorted.map((namespace) => {
        const value = namespace.namespace || "";
        const label = namespace.namespaceShowName || value || "public";
        return {
          id: schemaCacheKey(connectionId, "nacos-namespace", value || "public"),
          label,
          type: "nacos-namespace" as const,
          connectionId,
          nacosNamespace: value,
          nacosNamespaceName: label,
          comment: namespace.namespaceDesc || null,
          objectCount: namespace.configCount,
        };
      });
      if (sidebarSnapshot.accessControl.listUsers.supported === true || sidebarSnapshot.accessControl.listRoleBindings.supported === true) {
        children.push({
          id: `${connectionId}:nacos-access-control`,
          label: "nacos.accessControlSidebarLabel",
          type: "nacos-access-control" as const,
          connectionId,
          database: "",
          isExpanded: false,
          children: [],
        });
      }
      setChildren(targetNode, children);
      targetNode.isExpanded = true;
    });
  }

  function updateRedisDbKeyStats(connectionId: string, db: number, stats: { loaded?: number; total?: number; totalDelta?: number }) {
    const node = findNode(treeNodes.value, `${connectionId}:db${db}`);
    if (!node || node.type !== "redis-db") return;
    if (stats.loaded != null) node.loadedKeyCount = stats.loaded;
    if (stats.total != null) node.totalKeyCount = stats.total;
    if (stats.totalDelta != null && node.totalKeyCount != null) {
      node.totalKeyCount = Math.max(0, node.totalKeyCount + stats.totalDelta);
    }
    node.label = redisDatabaseLabel(db, getConfig(connectionId)?.redis_database_aliases, node.totalKeyCount);
  }

  // Re-fetch the authoritative per-db key counts (INFO keyspace, lightweight) and update
  // the sidebar db nodes' counts in place — WITHOUT rebuilding the tree, so already-loaded
  // key trees under expanded db nodes are preserved. Used after a Redis write command so the
  // `dbN (count)` labels reflect the new reality without a manual refresh.
  async function refreshRedisDbKeyCounts(connectionId: string) {
    const connNode = findConnectionNode(connectionId);
    if (!connNode) return;
    try {
      await ensureConnected(connectionId);
      const dbs = await api.redisListDatabases(connectionId);
      for (const db of dbs) {
        updateRedisDbKeyStats(connectionId, db.db, { total: db.keys });
      }
    } catch {
      // Best-effort: a failed count refresh must not disrupt the result view.
    }
  }

  async function loadMongoDatabases(connectionId: string) {
    const node = findConnectionNode(connectionId);
    if (!node) return;

    let load = beginTreeNodeLoad(node);
    try {
      await ensureConnected(connectionId);
      load = reclaimTreeNodeLoad(load, node);
      const dbs = await withMetadataLoadTimeout(connectionId, api.mongoListDatabases(connectionId), "MongoDB databases");
      const config = getConfig(connectionId);
      const visibleDbs = filterDatabaseNamesForConnection(dbs, config);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      pruneDatabaseVGroups({ connectionId, objectType: "databases" }, dbs);
      recordPrimaryVisibleObjectNames(connectionId, dbs);
      setChildren(
        targetNode,
        withSavedSqlRoot(
          connectionId,
          pageTreeChildren(
            node,
            sortSidebarNames(visibleDbs).map((db) => ({
              id: `${connectionId}:${db}`,
              label: db,
              type: "mongo-db" as const,
              connectionId,
              database: db,
              isExpanded: false,
              children: [],
            })),
          ),
          targetNode,
        ),
        { trustEmptyConnectionChildren: dbs.length > 0 && visibleDbs.length === 0 },
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadDynamoDbTables(connectionId: string) {
    const node = findConnectionNode(connectionId);
    if (!node) return;

    let load = beginTreeNodeLoad(node);
    try {
      await ensureConnected(connectionId);
      load = reclaimTreeNodeLoad(load, node);
      const config = getConfig(connectionId);
      const region = config?.database?.trim() || "us-east-1";
      const tables = await withMetadataLoadTimeout(connectionId, api.documentListCollections(connectionId, region), "DynamoDB tables");
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setChildren(
        targetNode,
        [...tables]
          .sort((left, right) => compareSidebarNames(left.name, right.name))
          .map((table) => ({
            id: `${connectionId}:__dynamodb_table:${table.id}`,
            label: table.name,
            type: "dynamodb-table" as const,
            connectionId,
            database: region,
            tableName: table.name,
            isExpanded: false,
          })),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  /**
   * Connect an Elasticsearch root without expanding or listing indices.
   * Used when first opening a connection (test/connect) — connectivity uses
   * GET / or the configured check path via ensureConnected/test_connection.
   * Expanding the node lists indices via loadElasticsearchIndices.
   */
  async function openElasticsearchConnectionTree(connectionId: string) {
    const node = findConnectionNode(connectionId);
    if (!node) return;

    // Only ensure connectivity (GET / or configured path); do not expand or list indices.
    try {
      await ensureConnected(connectionId);
    } catch (e) {
      recordMetadataLoadError(connectionId, e);
      throw e;
    }
  }

  async function loadElasticsearchIndices(connectionId: string) {
    const node = findConnectionNode(connectionId);
    if (!node) return;

    let load = beginTreeNodeLoad(node);
    try {
      await ensureConnected(connectionId);
      load = reclaimTreeNodeLoad(load, node);
      const isMeilisearch = getConfig(connectionId)?.db_type === "meilisearch";
      const isSolr = getConfig(connectionId)?.db_type === "solr";
      const isCouchDb = getConfig(connectionId)?.db_type === "couchdb";
      const collections = isMeilisearch
        ? sortSidebarNames(await withMetadataLoadTimeout(connectionId, api.meilisearchListIndexes(connectionId), "Meilisearch indexes")).map((name) => ({ name, aliases: [] as string[] }))
        : [...(await withMetadataLoadTimeout(connectionId, api.documentListCollections(connectionId, "default"), isSolr ? "Solr cores" : isCouchDb ? "CouchDB databases" : "Elasticsearch indices"))].sort((left, right) => compareSidebarNames(left.name, right.name));
      const indexNodes = collections.map((collection) => {
        const aliases = collection.aliases?.filter((alias) => alias.trim());
        return {
          id: `${connectionId}:__collection:${collection.name}`,
          label: collection.name,
          type: "elasticsearch-index" as const,
          connectionId,
          database: "default",
          isExpanded: false,
          ...(aliases?.length ? { searchAliases: aliases } : {}),
        };
      });
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setChildren(
        targetNode,
        withSavedSqlRoot(
          connectionId,
          [
            ...pageTreeChildren(node, indexNodes),
            ...(isMeilisearch
              ? [
                  {
                    id: `${connectionId}:__meilisearch_system`,
                    label: "meilisearch.systemManagement",
                    type: "meilisearch-system" as const,
                    connectionId,
                    database: "default",
                    isExpanded: false,
                  },
                ]
              : []),
          ],
          targetNode,
        ),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      const targetNode = treeNodeLoadTarget(load);
      if (targetNode && getConfig(connectionId)?.db_type === "meilisearch") {
        const existingChildren = (targetNode.children || []).filter((child) => child.type !== "meilisearch-system");
        setChildren(
          targetNode,
          withSavedSqlRoot(
            connectionId,
            [
              ...existingChildren,
              {
                id: `${connectionId}:__meilisearch_system`,
                label: "meilisearch.systemManagement",
                type: "meilisearch-system",
                connectionId,
                database: "default",
                isExpanded: false,
              },
            ],
            targetNode,
          ),
        );
        targetNode.isExpanded = true;
      }
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadMilvusDatabases(connectionId: string) {
    const node = findConnectionNode(connectionId);
    return runConnectionTreeMetadataLoad(connectionId, node, async (load) => {
      const dbs = await withMetadataLoadTimeout(connectionId, api.documentListDatabases(connectionId), "Milvus databases");
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      pruneDatabaseVGroups({ connectionId, objectType: "databases" }, dbs);
      setChildren(
        targetNode,
        withSavedSqlRoot(
          connectionId,
          sortSidebarNames(dbs).map((db) => ({
            id: `${connectionId}:${db}`,
            label: db,
            type: "vector-database" as const,
            connectionId,
            database: db,
            isExpanded: false,
            children: [],
          })),
          targetNode,
        ),
      );
      targetNode.isExpanded = true;
    });
  }

  async function loadVectorCollections(connectionId: string, database?: string) {
    const config = getConfig(connectionId);
    const isMilvus = config?.db_type === "milvus";
    const effectiveDb = database || config?.database || (config?.db_type === "chromadb" ? "default_database" : "default");
    // Milvus groups collections under a per-database node; other vector stores stay flat under the connection.
    const node = isMilvus && database ? findNode(treeNodes.value, `${connectionId}:${database}`) : findConnectionNode(connectionId);
    return runConnectionTreeMetadataLoad(connectionId, node, async (load) => {
      const collections = await withMetadataLoadTimeout(connectionId, api.vectorListCollections(connectionId, effectiveDb), "vector collections");
      const sorted = [...collections].sort((a, b) => a.name.localeCompare(b.name));
      const collectionChildren = sorted.map((info) => ({
        // Include the database for Milvus so same-named collections across databases don't collide.
        id: `${connectionId}:__vector_collection:${isMilvus ? `${effectiveDb}:${info.id}` : info.id}`,
        label: info.name,
        type: "vector-collection" as const,
        connectionId,
        database: effectiveDb,
        isExpanded: false,
        meta: { dimension: info.dimension, collectionId: info.id } as VectorCollectionMeta,
      }));
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setChildren(targetNode, isMilvus && database ? collectionChildren : withSavedSqlRoot(connectionId, collectionChildren, targetNode));
      targetNode.isExpanded = true;
    });
  }

  async function loadMongoCollections(connectionId: string, database: string) {
    const nodeId = `${connectionId}:${database}`;
    const node = findNode(treeNodes.value, nodeId);
    if (!node) return;

    const load = beginTreeNodeLoad(node);
    try {
      const collections = await api.mongoListCollections(connectionId, database);
      const collectionEntries = visibleMongoCollections(collections);
      const collectionChildren = [...collectionEntries]
        .sort((left, right) => compareSidebarNames(left.name, right.name))
        .map((col) => ({
          id: `${nodeId}:${col.name}`,
          label: col.name,
          type: "mongo-collection" as const,
          connectionId,
          database,
          meta: { collectionKind: toMongoCollectionKind(col.kind) },
          isExpanded: false,
        }));
      const children = [
        {
          id: `${nodeId}:__gridfs`,
          label: i18n.global.t("tree.gridfs"),
          type: "mongo-gridfs" as const,
          connectionId,
          database,
          isExpanded: false,
        },
        ...pageTreeChildren(node, collectionChildren),
      ];
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setChildren(targetNode, children);
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadSchemas(connectionId: string, database: string, options?: LoadTreeOptions) {
    if (options?.force && !options.background && !options.visibilityOnly) {
      // A forced reload is the app's "the schema set changed" signal (create/drop, or an
      // explicit refresh). Completion and the editor's schema picker hold their own
      // copies, so both have to go with it (#14582).
      invalidateCompletionCache(connectionId, database);
    }
    const configForScope = getConfig(connectionId);
    return runTreeMetadataLoad(
      {
        kind: "database-schemas",
        connectionId,
        database,
        driverProfile: metadataDriverProfile(configForScope),
      },
      async () => {
        const nodeId = `${connectionId}:${database}`;
        const node = findNode(treeNodes.value, nodeId);
        if (!node) return;
        let load = beginTreeNodeLoad(node);
        try {
          if (options?.connectedOnly) {
            if (!connectedIds.value.has(connectionId) || isConnectionClosedByUser(connectionId)) return;
          } else await ensureConnected(connectionId);
          load = reclaimTreeNodeLoad(load, node);
          const config = getConfig(connectionId);
          const needsMigration = needsPersistentSchemaMigration(config, database);
          if (!needsMigration && useCachedChildren(node, options, load)) return;
          const showSystemSchemas = config?.show_system_schemas === true;
          // schemas-v5 invalidates cached children created before the public
          // synonym scope was placed after all real schemas.
          const schemaCacheBase = effectiveDatabaseTypeForConnection(config) === "oracle" ? "schemas-v6-oracle-maintained" : supportsOracleDatabaseLinks(effectiveDatabaseTypeForConnection(config)) ? "schemas-v3-schema-navigation-v1" : config?.db_type === "xugu" ? "schemas-v5" : "schemas-v3";
          relationalNavigationDiscovery.delete(node.id);
          const cacheVersion = ownerAwareMetadataCacheVersion(config, schemaCacheBase);
          const cacheKey = () => schemaCacheKey(connectionId, database, `${cacheVersion}-visibility-v1`, showSystemSchemas ? "show-system" : "hide-system", JSON.stringify(getConfig(connectionId)?.schema_visibility?.databases[schemaVisibilityDatabaseKey(config, database)]) ?? "legacy");
          if (!needsMigration && !options?.force) {
            const cached = await loadPersistedTreeChildren(node, cacheKey(), load, { freshOnly: options?.background, background: options?.background });
            if (cached.hit) {
              if (cached.isStale) refreshStaleTreeNode(node);
              return;
            }
          }

          const { infos: schemaInfos, visibleNames } = await readVisibleSchemaSelection(connectionId, database, options?.force === true && !options.background && !options.visibilityOnly, options?.background);
          const schemas = sortSidebarSchemaInfos([...schemaInfos], effectiveDatabaseTypeForConnection(config) === "spanner");
          if (!treeNodeLoadTarget(load)) return;
          if (effectiveDatabaseTypeForConnection(config) === "oracle") await readRelationalNavigationDefault({ connectionId, database, kind: "schema", catalog: node.catalog });
          if (!treeNodeLoadTarget(load)) return;
          const visibleSchemaNames = new Set(visibleNames);
          // The public-synonym scope is a protocol namespace, not a user
          // schema. Keep it discoverable even when a visible-schema filter is
          // configured, while preserving the raw key for object routing.
          if (config?.db_type === "xugu" && schemas.some((schema) => isXuguPublicSynonymScope(schema.name))) {
            visibleSchemaNames.add(XUGU_PUBLIC_SYNONYM_SCOPE);
          }
          if (config?.db_type === "xugu" && schemas.some((schema) => isXuguSchedulerJobScope(schema.name))) {
            visibleSchemaNames.add(XUGU_SCHEDULER_JOB_SCOPE);
          }
          const schemaNodes: TreeNode[] = schemas
            .filter((schema) => visibleSchemaNames.has(schema.name))
            .map((schema) => {
              const s = schema.name;
              return {
                id: `${connectionId}:${database}:${s}`,
                label: config?.db_type === "xugu" ? xuguSchemaDisplayName(s) : config?.db_type === "spanner" ? spannerSchemaDisplayName(s) : s,
                type: "schema" as const,
                connectionId,
                database,
                schema: s,
                comment: schema.comment,
                isExpanded: false,
                children: [],
              };
            });
          if (schemas.length === 0 && connectionShouldDiscoverJdbcSchemas(getConfig(connectionId))) {
            // Generic JDBC drivers vary widely: prefer schema navigation when the
            // driver reports schemas, but keep the legacy flat object tree when it
            // reports none so non-schema engines do not expand into an empty node.
            await loadTables(connectionId, database, undefined, options);
            return;
          }
          // Schema-per-tenant databases can hold thousands of schemas; mount one page.
          const children = [...pageTreeChildren(node, schemaNodes)];
          if (isPostgresLikeForExtensions(getConfig(connectionId)?.db_type)) {
            children.push(buildExtensionManagementNode(connectionId, database));
            children.push(buildEventTriggersNode(connectionId, database));
          }
          if (isSidebarSearchQueryChanged(options)) return;
          const targetNode = treeNodeLoadTarget(load);
          if (!targetNode) return;
          setChildren(targetNode, children);
          await savePersistedTreeChildren(cacheKey(), children);
          const currentTargetNode = treeNodeLoadTarget(load);
          if (currentTargetNode) {
            if (!options?.background) currentTargetNode.isExpanded = true;
            await markRelationalNavigationDiscovered(currentTargetNode);
          }
        } catch (e) {
          if (isSupersededConnectionAttempt(e) && !treeNodeLoadTarget(load)) return;
          recordMetadataLoadError(connectionId, e, load);
          throw e;
        } finally {
          finishTreeNodeLoad(load);
        }
      },
      options,
    );
  }

  async function loadSqlServerDatabaseObjects(connectionId: string, database: string, options?: LoadTreeOptions) {
    const nodeId = `${connectionId}:${database}`;
    const node = findNode(treeNodes.value, nodeId);
    if (!node) return;
    if (options?.force && !options.background && !options.visibilityOnly) {
      // SQL Server schema sets load through this loader instead of loadSchemas;
      // a forced reload must drop the picker and completion caches the same way
      // so the editor cannot keep offering a stale schema list (#14582);
      // invalidateCompletionCache drops the schema picker cache with them.
      invalidateCompletionCache(connectionId, database);
    }
    let load = beginTreeNodeLoad(node);
    try {
      if (options?.connectedOnly) {
        if (!connectedIds.value.has(connectionId) || isConnectionClosedByUser(connectionId)) return;
      } else await ensureConnected(connectionId);
      load = reclaimTreeNodeLoad(load, node);
      const config = getConfig(connectionId);
      const needsMigration = needsPersistentSchemaMigration(config, database);
      if (!needsMigration && useCachedChildren(node, options, load)) return;
      const showSystemSchemas = config?.show_system_schemas === true;
      const cacheKey = () => schemaCacheKey(connectionId, database, "sqlserver-schemas-v6-visibility", showSystemSchemas ? "show-system" : "hide-system", JSON.stringify(getConfig(connectionId)?.schema_visibility?.databases[database]) ?? "legacy");
      relationalNavigationDiscovery.delete(node.id);
      if (!needsMigration && !options?.force) {
        const cached = await loadPersistedTreeChildren(node, cacheKey(), load, { freshOnly: options?.background, background: options?.background });
        if (cached.hit) {
          if (cached.isStale) refreshStaleTreeNode(node);
          return;
        }
      }
      const { visibleNames: schemas } = await readVisibleSchemaSelection(connectionId, database, options?.force === true && !options.background && !options.visibilityOnly, options?.background);
      const children = buildSqlServerDatabaseTreeNodes(connectionId, database, schemas);
      if (isSidebarSearchQueryChanged(options)) return;
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setChildren(targetNode, children);
      await savePersistedTreeChildren(cacheKey(), children);
      const currentTargetNode = treeNodeLoadTarget(load);
      if (currentTargetNode) {
        if (!options?.background) currentTargetNode.isExpanded = true;
        await markRelationalNavigationDiscovered(currentTargetNode);
      }
    } catch (e) {
      if (isSupersededConnectionAttempt(e) && !treeNodeLoadTarget(load)) return;
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadSqlServerLinkedServers(connectionId: string, options?: LoadTreeOptions) {
    const node = findNode(treeNodes.value, sqlServerLinkedRootId(connectionId));
    if (!node) return;
    let load = beginTreeNodeLoad(node);
    try {
      await ensureConnected(connectionId);
      load = reclaimTreeNodeLoad(load, node);
      if (useCachedChildren(node, options, load)) return;
      const config = getConfig(connectionId);
      const database = sqlServerLinkedRuntimeDatabase(config);
      const linkedServers = await withMetadataLoadTimeout(connectionId, api.listSqlServerLinkedServers(connectionId), "linked servers");
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setChildren(
        targetNode,
        linkedServers.map((server) => ({
          id: sqlServerLinkedServerId(connectionId, server.name),
          label: server.name,
          type: "linked-server" as const,
          connectionId,
          database,
          linkedServer: server.name,
          comment: [server.product, server.provider, server.data_source].filter(Boolean).join(" / ") || null,
          isExpanded: false,
          children: [],
        })),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadSqlServerLinkedServerCatalogs(node: TreeNode, options?: LoadTreeOptions) {
    if (!node.connectionId || !node.linkedServer) return;
    const connectionId = node.connectionId;
    const server = node.linkedServer;
    let load = beginTreeNodeLoad(node);
    try {
      await ensureConnected(connectionId);
      load = reclaimTreeNodeLoad(load, node);
      if (useCachedChildren(node, options, load)) return;
      const catalogs = await withMetadataLoadTimeout(connectionId, api.listSqlServerLinkedServerCatalogs(connectionId, server), `linked server catalogs for ${server}`);
      const database = node.database || sqlServerLinkedRuntimeDatabase(getConfig(connectionId));
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setChildren(
        targetNode,
        catalogs
          .filter((catalog) => catalog.name.trim())
          .map((catalog) => ({
            id: sqlServerLinkedCatalogId(connectionId, server, catalog.name),
            label: catalog.name,
            type: "linked-server-catalog" as const,
            connectionId,
            database,
            linkedServer: server,
            linkedCatalog: catalog.name,
            isExpanded: false,
            children: [],
          })),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadSqlServerLinkedServerSchemas(node: TreeNode, options?: LoadTreeOptions) {
    if (!node.connectionId || !node.linkedServer || !node.linkedCatalog) return;
    let load = beginTreeNodeLoad(node);
    try {
      if (options?.connectedOnly) {
        if (!connectedIds.value.has(node.connectionId) || isConnectionClosedByUser(node.connectionId)) return;
      } else await ensureConnected(node.connectionId);
      load = reclaimTreeNodeLoad(load, node);
      if (useCachedChildren(node, options, load)) return;
      const schemas = await withMetadataLoadTimeout(node.connectionId, api.listSqlServerLinkedServerSchemas(node.connectionId, node.linkedServer, node.linkedCatalog), `linked server schemas for ${node.linkedServer}.${node.linkedCatalog}`);
      const database = node.database || sqlServerLinkedRuntimeDatabase(getConfig(node.connectionId));
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setChildren(
        targetNode,
        sortSidebarNames(schemas)
          .filter((schema) => schema.trim())
          .map((schema) => {
            const encodedSchema = encodeSqlServerLinkedSchema({
              server: targetNode.linkedServer!,
              catalog: targetNode.linkedCatalog!,
              schema,
            });
            return {
              id: `${targetNode.connectionId}:${database}:${encodedSchema}`,
              label: schema,
              type: "linked-server-schema" as const,
              connectionId: targetNode.connectionId,
              database,
              schema: encodedSchema,
              linkedServer: targetNode.linkedServer,
              linkedCatalog: targetNode.linkedCatalog,
              linkedSchema: schema,
              isExpanded: false,
              children: [],
            };
          }),
      );
      if (!options?.background) targetNode.isExpanded = true;
      await markRelationalNavigationDiscovered(targetNode);
    } catch (e) {
      recordMetadataLoadError(node.connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  // Doris / StarRocks multi-catalog: load the databases under a catalog node.
  async function loadDorisCatalogDatabases(node: TreeNode, options?: LoadTreeOptions) {
    if (!node.connectionId || !node.catalog) return;
    const connectionId = node.connectionId;
    const catalog = node.catalog;
    let load = beginTreeNodeLoad(node);
    try {
      if (options?.connectedOnly) {
        if (!connectedIds.value.has(connectionId) || isConnectionClosedByUser(connectionId)) return;
      } else await ensureConnected(connectionId);
      load = reclaimTreeNodeLoad(load, node);
      if (useCachedChildren(node, options, load)) return;
      const config = getConfig(connectionId);
      const databases = await withMetadataLoadTimeout(connectionId, api.listDorisCatalogDatabases(connectionId, catalog), "databases");
      const visibleNames = filterDatabaseNamesForConnection(
        databases.map((database) => database.name),
        config,
      );
      const visibleNameSet = new Set(visibleNames);
      const visibleDatabases = databases.filter((database) => visibleNameSet.has(database.name));
      let databaseNodes: TreeNode[];
      if (isInternalDorisCatalog(node.catalogType, catalog)) {
        // The internal catalog's databases are rendered as standard database
        // nodes so they reuse the existing table-loading / table-open paths.
        // Detection is type-based (catalogType=`internal`), so StarRocks
        // `default_catalog` routes here too — its tables carry no catalog.
        databaseNodes = buildDatabaseTreeNodes(connectionId, visibleDatabases, { includeDefaultWhenEmpty: false });
      } else {
        databaseNodes = sortSidebarDatabases(visibleDatabases).flatMap((database) => {
          const name = database.name.trim();
          if (!name) return [];
          return [
            {
              id: dorisCatalogDatabaseId(connectionId, catalog, name),
              label: name,
              type: "database" as const,
              connectionId,
              database: name,
              catalog,
              isExpanded: false,
              children: [],
            },
          ];
        });
      }
      if (isSidebarSearchQueryChanged(options)) return;
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      pruneDatabaseVGroups(
        { connectionId, catalog, objectType: "databases" },
        databases.map((database) => database.name),
      );
      setChildren(targetNode, databaseNodes);
      if (!options?.background) targetNode.isExpanded = true;
      await markRelationalNavigationDiscovered(targetNode);
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  // Doris / StarRocks multi-catalog: load tables under an external-catalog
  // database node. External catalogs only expose tables/views, so a flat list
  // (no routines/sequences/triggers) is rendered.
  async function loadDorisCatalogTables(node: TreeNode, options?: LoadTreeOptions) {
    if (!node.connectionId || !node.database || !node.catalog) return;
    const connectionId = node.connectionId;
    const { database, catalog } = node;
    const configForScope = getConfig(connectionId);
    const simpleObjectDisplayForScope = sidebarNavigationSettings(useSettingsStore().editorSettings, connectionId).sidebarObjectDisplay === "simple";
    const objectTypesForScope = simpleObjectDisplayForScope ? supportedSidebarObjectTypes(configForScope, database) : undefined;
    const searchFilterForScope = activeTreeLoadSearchFilter(options);
    const pageSizeForScope = sidebarObjectGroupPageSize();
    return runTreeMetadataLoad(
      {
        kind: "schema-tables",
        connectionId,
        database,
        schema: undefined,
        nodeKind: "database",
        objectTypes: objectTypesForScope,
        searchFilter: searchFilterForScope,
        limit: simpleObjectDisplayForScope ? (searchFilterForScope ? SIDEBAR_TABLE_SEARCH_RESULT_BUDGET : pageSizeForScope + 1) : undefined,
        offset: 0,
        sidebarDisplayMode: simpleObjectDisplayForScope ? "simple" : "grouped",
        driverProfile: metadataDriverProfile(configForScope),
        extra: { catalog: node.catalog, linkedServer: node.linkedServer, linkedCatalog: node.linkedCatalog, linkedSchema: node.linkedSchema, ...(options?.sidebarTableSearchParentId ? { sidebarTableSearchParentId: options.sidebarTableSearchParentId } : {}) },
      },
      async () => {
        let load = beginTreeNodeLoad(node);
        try {
          if (options?.connectedOnly) {
            if (!connectedIds.value.has(connectionId) || isConnectionClosedByUser(connectionId)) return;
          } else await ensureConnected(connectionId);
          load = reclaimTreeNodeLoad(load, node);
          if (useCachedChildren(node, options, load)) return;
          const searchFilter = activeTreeLoadSearchFilter(options);
          const tableNameFilter = activeTableNameFilterForScope({
            connectionId,
            database,
            nodeKind: "simple-tables",
            catalog,
          });
          const cacheKey = schemaCacheKey(connectionId, `doris-catalog:${catalog}`, database, "objects-simple-v6");
          if (!options?.force && !searchFilter && !tableNameFilter) {
            const cached = await loadPersistedTreeChildren(node, cacheKey, load, { freshOnly: options?.background, background: options?.background });
            if (cached.hit) {
              if (cached.isStale) refreshStaleTreeNode(node);
              return;
            }
          }
          const pageSize = pageSizeForScope;
          const fetchLimit = searchFilter ? SIDEBAR_TABLE_SEARCH_RESULT_BUDGET : pageSize + 1;
          const fetchOffset = searchFilter ? undefined : 0;
          const tables = await withMetadataLoadTimeout(connectionId, listTablesWithOptionalTableNameFilter(connectionId, database, "", searchFilter, fetchLimit, fetchOffset, objectTypesForScope, catalog, tableNameFilter), "tables");
          const hasMore = searchFilter ? false : tables.length > pageSize;
          const pageTables = hasMore ? tables.slice(0, pageSize) : tables;
          indexCompletionTables(connectionId, database, undefined, tableInfosToCompletionTables(pageTables, undefined), catalog);
          let children = buildTableTreeNodes({
            nodeId: node.id,
            connectionId,
            database,
            schema: undefined,
            tables: pageTables,
            catalog,
          });
          if (hasMore && !searchFilter) {
            children = [...children, buildLoadMoreNode(node, pageSize, pageSize)];
          }
          children = await loadMissingTableVGroupMembers(node, children, load, "", undefined, searchFilter, tableNameFilter);
          if (isTreeLoadSearchChanged(searchFilter, options)) return;
          if (!tableNameFilterRevisionMatches(options)) return;
          const targetNode = treeNodeLoadTarget(load);
          if (!targetNode) return;
          targetNode.objectCount = children.filter((child) => child.type !== "load-more").length;
          setChildren(targetNode, children);
          if (!searchFilter && !options?.sidebarTableSearchParentId && !tableNameFilter) {
            await savePersistedTreeChildren(cacheKey, children);
          }
          const currentTargetNode = treeNodeLoadTarget(load);
          if (currentTargetNode && !options?.background) currentTargetNode.isExpanded = true;
        } catch (e) {
          recordMetadataLoadError(connectionId, e, load);
          throw e;
        } finally {
          finishTreeNodeLoad(load);
        }
      },
      options,
    );
  }

  async function loadTables(connectionId: string, database: string, schema?: string, options?: LoadTreeOptions) {
    if (options?.connectedOnly && (!connectedIds.value.has(connectionId) || isConnectionClosedByUser(connectionId))) return;
    const configForScope = getConfig(connectionId);
    const scopeNode = findNode(treeNodes.value, schema != null ? `${connectionId}:${database}:${schema}` : `${connectionId}:${database}`);
    const canonicalDirectory = usesNativeRelationalDirectory(configForScope) && !scopeNode?.linkedServer && !activeTreeLoadSearchFilter(options) && !options?.sidebarTableSearchParentId;
    const simpleObjectDisplayForScope = !canonicalDirectory && sidebarNavigationSettings(useSettingsStore().editorSettings, connectionId).sidebarObjectDisplay === "simple";
    const objectTypesForScope = simpleObjectDisplayForScope ? sidebarObjectTypesForScope(configForScope, database, schema) : undefined;
    const searchFilter = activeTreeLoadSearchFilter(options);
    const querySchemaForScope = connectionObjectTreeQuerySchema(configForScope, database, schema);
    const effectiveSchemaForScope = connectionObjectTreeNodeSchema(configForScope, database, schema);
    const tableNameFilterForScope = activeTableNameFilterForScope({
      connectionId,
      database,
      schema: effectiveSchemaForScope ?? querySchemaForScope,
      nodeKind: simpleObjectDisplayForScope ? "simple-tables" : "group-tables",
    });
    if (!options?.force && !options?.background && simpleObjectDisplayForScope && !searchFilter && !options?.sidebarTableSearchParentId && !tableNameFilterForScope) {
      // `schema != null`, not truthiness: Cloud Spanner's GoogleSQL default schema is the empty
      // string, and its node id carries the trailing separator (`conn:db:`). A truthiness test
      // collapses that to the database node id, so the loaded tables were attached to the
      // database node instead of the schema node, leaving `(default)` permanently empty.
      const nodeId = schema != null ? `${connectionId}:${database}:${schema}` : `${connectionId}:${database}`;
      const cacheKey = schemaCacheKey(connectionId, database, schema || "", objectTreeCacheVersion(configForScope, database, schema, "objects-simple-v9"));
      const parent = findNode(treeNodes.value, nodeId);
      if (parent && isPostgresTreeParent(parent) && !isTreeNodeChildrenLoaded(parent.id)) {
        const restored = await hydratePostgresTree(parent, cacheKey);
        if (restored !== "miss") return;
        options = { ...options, force: true };
      } else if (await hydrateTreeNodeFromCache(parent, cacheKey)) {
        void loadTables(connectionId, database, schema, { ...options, force: true }).catch(() => undefined);
        return;
      }
    }
    return runTreeMetadataLoad(
      {
        kind: "schema-tables",
        connectionId,
        database,
        schema,
        nodeKind: schema != null ? "schema" : "database",
        objectTypes: objectTypesForScope,
        searchFilter: activeTreeLoadSearchFilter(options),
        limit: simpleObjectDisplayForScope ? sidebarObjectGroupPageSize() + 1 : undefined,
        offset: 0,
        sidebarDisplayMode: simpleObjectDisplayForScope ? "simple" : "grouped",
        driverProfile: metadataDriverProfile(configForScope),
        extra: options?.sidebarTableSearchParentId ? { sidebarTableSearchParentId: options.sidebarTableSearchParentId } : undefined,
      },
      async () => {
        // `schema != null`, not truthiness: Cloud Spanner's GoogleSQL default schema is the empty
        // string, and its node id carries the trailing separator (`conn:db:`). A truthiness test
        // collapses that to the database node id, so the loaded tables were attached to the
        // database node instead of the schema node, leaving `(default)` permanently empty.
        const nodeId = schema != null ? `${connectionId}:${database}:${schema}` : `${connectionId}:${database}`;
        const node = findNode(treeNodes.value, nodeId);
        if (!node) return;
        if (isPostgresTreeParent(node) && options?.force && !options.visibilityOnly) invalidateMetadataCaches({ connectionId: node.connectionId, database: node.database });
        // ensureConnected may legitimately replace the connection lifetime.
        // Preserve navigation/config scope across it, then capture the new
        // lifetime before issuing any metadata request.
        let pgIsCurrent = postgresTreeScopeGuard(node, false);
        let load = beginTreeNodeLoad(node);
        try {
          if (options?.connectedOnly) {
            if (!connectedIds.value.has(connectionId) || isConnectionClosedByUser(connectionId)) return;
          } else await ensureConnected(connectionId);
          load = reclaimTreeNodeLoad(load, node);
          if (!pgIsCurrent()) return;
          pgIsCurrent = postgresTreeScopeGuard(node);
          const loadDirectory = async () => {
            const target = treeNodeLoadTarget(load);
            if (!target) return;
            if (options?.force) {
              for (const source of target.children ?? []) {
                if (!objectTypesForGroupNode(source.type, effectiveDatabaseTypeForConnection(configForScope))) continue;
                // Refresh the directory itself. setChildren keeps loaded details for
                // matching tables and drops the markers of removed entries.
                loadedTreeNodeChildrenIds.value.delete(source.id);
                confirmedEmptyTreeNodeIds.value.delete(source.id);
                forgetFilteredObjectGroupChildren(source.id);
                treeNodeLoads.invalidatePrefix(source.id);
                completeRelationalDirectories.delete(source.id);
                source.objectCount = undefined;
                source.oracleNavigationStatus = { kind: "unknown", reason: "" };
              }
            }
            const ids = new Set((target.children ?? []).filter((child) => objectTypesForGroupNode(child.type, effectiveDatabaseTypeForConnection(configForScope))).map((child) => child.id));
            const initialPages = preloadRelationalNavigation(connectionId, ids, options?.force === true);
            const pages = [
              ...new Map(
                [...ids].flatMap((id) => {
                  const page = relationalDirectoryPages.get(id);
                  return page?.isCurrent(id) ? [[page.key, page] as const] : [];
                }),
              ).values(),
            ];
            await Promise.all([initialPages, ...pages.map((page) => relationalNavigationQueue.enqueue(page.key, page.read, !options?.background))]);
          };
          if (useCachedChildren(node, options, load)) {
            if (canonicalDirectory) await loadDirectory();
            return;
          }
          const simpleObjectDisplay = !canonicalDirectory && sidebarNavigationSettings(useSettingsStore().editorSettings, connectionId).sidebarObjectDisplay === "simple";
          const searchFilter = activeTreeLoadSearchFilter(options);
          const config = getConfig(connectionId);
          const objectTreeProfile = driverProfileObjectTreeProfileForConnection(config);
          const isPublicSynonymScope = config?.db_type === "xugu" && isXuguPublicSynonymScope(schema);
          const isSchedulerJobScope = config?.db_type === "xugu" && isXuguSchedulerJobScope(schema);
          const baseCacheVersion = objectTreeCacheVersion(config, database, schema, canonicalDirectory ? "objects-grouped-v10-directory" : simpleObjectDisplay ? "objects-simple-v9" : "objects-grouped-v9");
          const cacheVersion = !simpleObjectDisplay && objectTreeProfile?.cacheKey ? `${baseCacheVersion}:${objectTreeProfile.cacheKey}` : baseCacheVersion;
          const cacheKey = schemaCacheKey(connectionId, database, schema || "", cacheVersion);
          const querySchema = connectionObjectTreeQuerySchema(config, database, schema);
          const effectiveSchema = connectionObjectTreeNodeSchema(config, database, schema);
          const tableNameFilter = activeTableNameFilterForScope({
            connectionId,
            database,
            schema: simpleObjectDisplay ? (effectiveSchema ?? querySchema) : schema,
            nodeKind: simpleObjectDisplay ? "simple-tables" : "group-tables",
          });
          const isSidebarTableSearch = !!options?.sidebarTableSearchParentId;
          if (!isPostgresTreeParent(node) && !options?.force && !searchFilter && !tableNameFilter) {
            const cached = await loadPersistedTreeChildren(node, cacheKey, load, { freshOnly: options?.background, background: options?.background });
            if (cached.hit) {
              if (canonicalDirectory) await loadDirectory();
              if (simpleObjectDisplay && !isSidebarTableSearch && supportsSchemaIndexManagement(effectiveDatabaseTypeForConnection(config))) {
                void loadSimpleSupplementalObjectChildren({ node, nodeId, connectionId, database, querySchema, effectiveSchema, objectTypes: ["INDEX"], cacheKey, loadOptions: { ...options, force: true }, load });
              }
              if (cached.isStale) refreshStaleTreeNode(node);
              return;
            }
          }

          const nonTableObjectTypes = simpleObjectDisplay ? sidebarObjectTypesForScope(config, database, schema).filter((objectType) => objectType !== "TABLE") : [];
          let children: TreeNode[];
          let nextObjectCount: number | undefined;
          if (simpleObjectDisplay && !isPublicSynonymScope && !isSchedulerJobScope) {
            const pageSize = sidebarObjectGroupPageSize();
            const page = await loadPagedSimpleTableChildren({
              nodeId,
              connectionId,
              database,
              querySchema,
              effectiveSchema,
              nonTableObjectTypes: isSidebarTableSearch ? [] : nonTableObjectTypes,
              offset: 0,
              pageSize,
              searchFilter: options?.searchFilter === "" ? "" : searchFilter || undefined,
              pagedSearch: isSidebarTableSearch,
              force: options?.force,
            });
            const globalPageSearch = (config?.db_type === "oceanbase-oracle" || triggerObjectReadOptions(connectionId, nonTableObjectTypes)) && !isSidebarTableSearch ? searchFilter : undefined;
            children = page.hasMore && (!searchFilter || isSidebarTableSearch || globalPageSearch !== undefined) ? appendTableTreeLoadMoreNode(page.children, buildLoadMoreNode(node, page.nextOffset, pageSize, page.nextAnchor, globalPageSearch), page.loadMoreParent) : page.children;
            nextObjectCount = page.objectCount;
          } else if (simpleObjectDisplay) {
            // The synthetic public scope contains no tables. Avoid issuing a
            // table-list query against the protocol namespace; supplemental
            // object loading below will add only its SYNONYM entries.
            children = [];
            nextObjectCount = 0;
          } else {
            children = buildObjectGroupPlaceholderNodes({
              nodeId,
              connectionId,
              database,
              schema: effectiveSchema,
              objectTypes: sidebarObjectTypesForScope(config, database, schema),
              groupOverrides: objectTreeProfile?.groupOverrides,
            });
            if (!schema && isPostgresLikeForExtensions(config?.db_type)) {
              children.push(buildExtensionManagementNode(connectionId, database));
              children.push(buildEventTriggersNode(connectionId, database));
            }
          }
          const childCountBeforeMembers = children.length;
          children = await loadMissingTableVGroupMembers(node, children, load, querySchema, effectiveSchema, searchFilter, tableNameFilter);
          if (nextObjectCount !== undefined) nextObjectCount += children.length - childCountBeforeMembers;
          if (!pgIsCurrent() || isTreeLoadSearchChanged(searchFilter, options)) return;
          if (!tableNameFilterRevisionMatches(options)) return;
          const targetNode = treeNodeLoadTarget(load);
          if (!targetNode) return;
          if (nextObjectCount !== undefined) targetNode.objectCount = nextObjectCount;
          if (isPostgresTreeParent(targetNode) && options?.force) replaceLoadedPartitionGroups(targetNode, children);
          setChildren(targetNode, children);
          if (simpleObjectDisplay && sidebarNavigationSettings(useSettingsStore().editorSettings, connectionId).sidebarObjectDisplay !== "simple") {
            finishTreeNodeLoad(beginTreeNodeLoad(targetNode));
            return;
          }
          if (!searchFilter && !isSidebarTableSearch && !tableNameFilter) {
            await savePersistedTreeChildren(cacheKey, children, targetNode);
            // grouped 显示下这里加载的是分组占位节点；xugu 协议命名空间的空列表也不代表表被删。
            pruneTableVGroupStaleMembers(targetNode, children, simpleObjectDisplay && !isPublicSynonymScope && !isSchedulerJobScope);
          }
          if (!pgIsCurrent()) return;
          const currentTargetNode = treeNodeLoadTarget(load);
          if (!currentTargetNode) return;
          if (!options?.background) currentTargetNode.isExpanded = true;
          if (canonicalDirectory) await loadDirectory();
          const exactIndexSupplement = supportsSchemaIndexManagement(effectiveDatabaseTypeForConnection(config));
          if (simpleObjectDisplay && (!searchFilter || exactIndexSupplement) && !isSidebarTableSearch && nonTableObjectTypes.length > 0) {
            void loadSimpleSupplementalObjectChildren({
              node: currentTargetNode,
              nodeId,
              connectionId,
              database,
              querySchema,
              effectiveSchema,
              objectTypes: (config?.db_type === "oceanbase-oracle" || triggerObjectReadOptions(connectionId, nonTableObjectTypes)) && !tableNameFilter ? nonTableObjectTypes.filter((type) => type === "INDEX") : nonTableObjectTypes,
              cacheKey,
              loadOptions: options,
              load,
            });
          }
        } catch (e) {
          recordMetadataLoadError(connectionId, e, load);
          throw e;
        } finally {
          finishTreeNodeLoad(load);
        }
      },
      options,
    );
  }

  async function loadObjectGroupFirstPage(node: TreeNode, options?: LoadTreeOptions): Promise<void> {
    const directory = !options?.force && !activeTreeLoadSearchFilter(options) ? relationalDirectoryPages.get(node.id) : undefined;
    if (directory?.isCurrent(node.id)) {
      await relationalNavigationQueue.enqueue(directory.key, directory.read, true);
      if (treeNodeInSidebarTree(node) && node.connectionId && connectedIds.value.has(node.connectionId)) node.isExpanded = true;
      return;
    }
    if (options?.sidebarSearch) {
      return withSidebarSearchLoad(node.connectionId, () => loadObjectGroupFirstPage(node, { ...options, sidebarSearch: false }));
    }
    // Queued search/refresh tasks can outlive disconnect, which removes their nodes.
    if (!treeNodeInSidebarTree(node)) return;
    const packageOwnerId = packageMemberGroupOwnerId(node);
    const packageConfig = node.connectionId ? getConfig(node.connectionId) : undefined;
    if (packageOwnerId && effectiveDatabaseTypeForConnection(packageConfig) === "xugu") {
      const packageNode = findNode(treeNodes.value, packageOwnerId);
      if (packageNode?.type === "package") await loadPackageMembers(packageNode, options);
      return;
    }

    const configForScope = node.connectionId ? getConfig(node.connectionId) : undefined;
    const objectTypesForScope = objectTypesForGroupNode(node.type, effectiveDatabaseTypeForConnection(configForScope));
    const pageSizeForScope = sidebarObjectGroupPageSize();
    const searchFilter = activeTreeLoadSearchFilter(options);
    const querySchemaForScope = connectionObjectTreeQuerySchema(configForScope, node.database || "", node.schema);
    const effectiveSchemaForScope = connectionObjectTreeNodeSchema(configForScope, node.database || "", node.schema);
    const tableNameFilterForScope = activeTableNameFilterForScope({
      connectionId: node.connectionId,
      database: node.database,
      schema: effectiveSchemaForScope ?? querySchemaForScope,
      nodeKind: node.type,
      catalog: node.catalog,
    });
    return runTreeMetadataLoad(
      {
        kind: "object-group",
        connectionId: node.connectionId,
        database: node.database,
        schema: node.schema,
        nodeKind: node.type,
        objectTypes: objectTypesForScope,
        searchFilter: activeTreeLoadSearchFilter(options),
        limit: pageSizeForScope + 1,
        offset: 0,
        driverProfile: metadataDriverProfile(configForScope),
        extra: { catalog: node.catalog, linkedServer: node.linkedServer, linkedCatalog: node.linkedCatalog, linkedSchema: node.linkedSchema, ...(options?.sidebarTableSearchParentId ? { sidebarTableSearchParentId: options.sidebarTableSearchParentId } : {}) },
      },
      async () => {
        if (!node.connectionId || !hasTreeNodeDatabaseContext(node)) return;
        if (!isSchemaIndexGroup(node) && !options?.force && !searchFilter && !options?.sidebarTableSearchParentId && !tableNameFilterForScope) {
          if (isPostgresTreeParent(node) && !isTreeNodeChildrenLoaded(node.id)) {
            const restored = await hydratePostgresTree(node, objectGroupCacheKey(node));
            if (restored !== "miss") {
              if (restored === "hit") options?.onChildrenApplied?.(node);
              return;
            }
            options = { ...options, force: true };
          } else if (!isPostgresTreeParent(node) && (await hydrateTreeNodeFromCache(node, objectGroupCacheKey(node)))) {
            forgetFilteredObjectGroupChildren(node.id);
            void loadObjectGroupFirstPage(node, { ...options, force: true }).catch(() => undefined);
            return;
          }
        }
        if (isPostgresTreeParent(node) && options?.force && !options.visibilityOnly) invalidateMetadataCaches({ connectionId: node.connectionId, database: node.database });
        // ensureConnected may legitimately replace the connection lifetime.
        // Preserve navigation/config scope across it, then capture the new
        // lifetime before issuing any metadata request.
        let pgIsCurrent = postgresTreeScopeGuard(node, false);
        let load = beginTreeNodeLoad(node);
        try {
          await ensureConnected(node.connectionId);
          load = reclaimTreeNodeLoad(load, node);
          if (!pgIsCurrent()) return;
          pgIsCurrent = postgresTreeScopeGuard(node);
          if (useCachedChildren(node, options, load)) {
            forgetFilteredObjectGroupChildren(node.id);
            return;
          }
          const objectTypes = objectTypesForGroupNode(node.type, effectiveDatabaseTypeForConnection(getConfig(node.connectionId)));
          const parentNodeId = objectGroupRefreshParentId(node);
          if (!objectTypes || !parentNodeId) return;

          const config = getConfig(node.connectionId);
          const querySchema = connectionObjectTreeQuerySchema(config, node.database, node.schema);
          const effectiveSchema = connectionObjectTreeNodeSchema(config, node.database, node.schema);
          const cacheKey = objectGroupCacheKey(node);
          const searchFilter = activeTreeLoadSearchFilter(options);
          const tableNameFilter = activeTableNameFilterForScope({
            connectionId: node.connectionId,
            database: node.database,
            schema: node.schema,
            nodeKind: node.type,
            catalog: node.catalog,
          });
          const isSidebarTableSearch = !!options?.sidebarTableSearchParentId;
          const globalPageSearch = (config?.db_type === "oceanbase-oracle" || isSchemaIndexGroup(node) || triggerObjectReadOptions(node.connectionId, objectTypes, node.catalog)) && !isSidebarTableSearch ? searchFilter : undefined;
          if (!isPostgresTreeParent(node) && !isSchemaIndexGroup(node) && !options?.force && !searchFilter && !tableNameFilter) {
            const cached = await loadPersistedTreeChildren(node, cacheKey, load, { freshOnly: options?.background, background: options?.background });
            if (cached.hit) {
              forgetFilteredObjectGroupChildren(node.id);
              if (cached.isStale) refreshStaleTreeNode(node);
              return;
            }
          }

          const cacheRevision = reusableTreeCacheRevision(node);
          const wantsOnlyTablesOrViews = objectTypes.every((objectType) => objectType === "TABLE" || objectType === "VIEW" || objectType === "MATERIALIZED_VIEW");
          let children: TreeNode[];
          let nextObjectCount: number;
          if (wantsOnlyTablesOrViews) {
            const page = await loadPagedTableGroupChildren({
              node,
              parentNodeId,
              querySchema,
              effectiveSchema,
              objectTypes,
              offset: 0,
              pageSize: sidebarObjectGroupPageSize(),
              searchFilter: options?.searchFilter === "" ? "" : searchFilter || undefined,
              pagedSearch: isSidebarTableSearch,
              force: options?.force,
            });
            children =
              page.hasMore && (!searchFilter || isSidebarTableSearch || globalPageSearch !== undefined) ? appendTableTreeLoadMoreNode(page.children, buildLoadMoreNode(node, page.nextOffset, sidebarObjectGroupPageSize(), page.nextAnchor, globalPageSearch), page.loadMoreParent) : page.children;
            nextObjectCount = page.objectCount;
          } else {
            const pageSize = sidebarObjectGroupPageSize();
            const page = await loadPagedObjectGroupChildren({
              node,
              parentNodeId,
              querySchema,
              effectiveSchema,
              objectTypes,
              offset: 0,
              pageSize,
              searchFilter: searchFilter || undefined,
              force: options?.force,
            });
            children = page.hasMore && (!searchFilter || globalPageSearch !== undefined) ? [...page.children, buildLoadMoreNode(node, page.nextOffset, pageSize, page.nextAnchor, globalPageSearch)] : page.children;
            nextObjectCount = page.objectCount;
          }
          const childCountBeforeMembers = children.length;
          children = await loadMissingTableVGroupMembers(node, children, load, querySchema, effectiveSchema, searchFilter, effectiveTableNameFilterForNode(node, tableNameFilter));
          nextObjectCount += children.length - childCountBeforeMembers;
          if (isTdengineTableGroup(node) && cacheRevision !== reusableTreeCacheRevision(node)) return;
          if (!pgIsCurrent() || isTreeLoadSearchChanged(searchFilter, options)) return;
          if (!tableNameFilterRevisionMatches(options)) return;
          const targetNode = treeNodeLoadTarget(load);
          if (!targetNode) return;
          if (searchFilter && !filteredObjectGroupChildrenIds.has(targetNode.id) && isTreeNodeChildrenLoaded(targetNode.id)) {
            // Capture the first transition into a filtered projection only; later
            // keystrokes re-filter the same group and must keep the original list.
            filteredObjectGroupChildrenSnapshots.set(targetNode.id, {
              children: targetNode.children ?? [],
              objectCount: targetNode.objectCount,
            });
          }
          targetNode.oracleNavigationStatus = undefined;
          targetNode.objectCount = nextObjectCount;
          if (isReusableTreeParent(targetNode) && options?.force) replaceLoadedPartitionGroups(targetNode, children);
          setChildren(targetNode, children);
          if (searchFilter) filteredObjectGroupChildrenIds.add(targetNode.id);
          else forgetFilteredObjectGroupChildren(targetNode.id);
          options?.onChildrenApplied?.(targetNode);
          if (!isSchemaIndexGroup(node) && !searchFilter && !isSidebarTableSearch && !tableNameFilter) {
            await savePersistedTreeChildren(cacheKey, children, targetNode);
            if (isTdengineTableGroup(node) && cacheRevision !== reusableTreeCacheRevision(node)) return;
            pruneTableVGroupStaleMembers(targetNode, children, tableVGroupKindOfContainerNode(targetNode) !== null);
          }
          if (!pgIsCurrent()) return;
          const currentTargetNode = treeNodeLoadTarget(load);
          if (currentTargetNode) currentTargetNode.isExpanded = true;
        } catch (e) {
          const failedTarget = treeNodeLoadTarget(load);
          if (failedTarget) {
            failedTarget.oracleNavigationStatus = directoryNavigationError(e);
            failedTarget.objectCount = undefined;
          }
          recordMetadataLoadError(node.connectionId, e, load);
          throw e;
        } finally {
          finishTreeNodeLoad(load);
        }
      },
      options,
    );
  }

  function shouldAutoLoadAllTableGroupChildren(node: TreeNode, options?: LoadTreeOptions): boolean {
    if (node.type !== "group-tables" || !node.connectionId) return false;
    if (getConfig(node.connectionId)?.sidebar_auto_load_all_tables !== true) return false;
    // Search projections have their own bounded/paged lifecycle. Automatically
    // draining those pages would turn a filter operation into an unbounded load
    // and could replace the unfiltered snapshot that clearing search restores.
    return !options?.sidebarSearch && !options?.sidebarTableSearchParentId && !activeTreeLoadSearchFilter(options);
  }

  async function loadObjectGroupChildren(node: TreeNode, options?: LoadTreeOptions): Promise<void> {
    if (shouldAutoLoadAllTableGroupChildren(node, options)) {
      await loadAllObjectGroupChildren(node, options);
      return;
    }
    await loadObjectGroupFirstPage(node, options);
  }

  async function loadCustomTypeChildren(node: TreeNode, options?: LoadTreeOptions) {
    if (node.type !== "type" || !node.connectionId || !hasTreeNodeDatabaseContext(node)) return;
    let load = beginTreeNodeLoad(node);
    try {
      await ensureConnected(node.connectionId);
      load = reclaimTreeNodeLoad(load, node);
      if (useCachedChildren(node, options, load)) return;
      const schema = node.schema || node.database;
      const details = await api.getCustomTypeDetails(node.connectionId, node.database, schema, node.objectName || node.label);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      const children = buildCustomTypeTreeChildren(targetNode, details);
      targetNode.customTypeKind = details.kind;
      const attributesRead = details.oracleMetadata?.attributesRead;
      targetNode.hasMembers = attributesRead && attributesRead.state !== "available" ? undefined : children.length > 0;
      setChildren(targetNode, children);
      if (attributesRead && attributesRead.state !== "available") clearLoadedChildrenCache(targetNode.id);
      targetNode.isExpanded = children.length > 0;
    } catch (error) {
      recordMetadataLoadError(node.connectionId, error, load);
      throw error;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadMoreObjectGroupChildren(node: TreeNode, options?: { searchFilter?: string; force?: boolean }) {
    if (node.type !== "load-more" || !node.loadMore) return;
    const loadMore = node.loadMore;
    const parent = findNode(treeNodes.value, node.loadMore.parentId);
    if (parent && isLazyChildTableGroup(parent)) {
      node.isLoading = true;
      try {
        await loadTableChildTables(parent.id, loadMore.offset, loadMore.pageSize);
      } finally {
        node.isLoading = false;
      }
      return;
    }
    if (parent?.type === "connection" && parent.connectionId && getConfig(parent.connectionId)?.db_type === "redis") {
      // The full database list is already fetched in one cheap call, so "load
      // more" here just re-renders it without the display-limit truncation
      // instead of paging through another backend round trip.
      node.isLoading = true;
      try {
        await loadRedisDatabases(parent.connectionId, { showAll: true });
      } finally {
        node.isLoading = false;
      }
      return;
    }
    if (parent && isPagedTreeLoadMore(parent, node)) {
      // Databases, schemas, indices and collections page through a client-side list.
      node.isLoading = true;
      try {
        await showMorePagedTreeChildren(parent);
      } finally {
        node.isLoading = false;
      }
      return;
    }
    if (!parent?.connectionId || !hasTreeNodeDatabaseContext(parent)) return;
    const parentConnectionId = parent.connectionId;
    const configForScope = getConfig(parentConnectionId);
    const objectTypesForScope = loadMore.objectType === "INDEX" ? (["INDEX"] as DatabaseObjectTreeKind[]) : objectTypesForGroupNode(parent.type, effectiveDatabaseTypeForConnection(configForScope));
    const searchFilter = loadMore.searchFilter ?? options?.searchFilter;
    const globalSearchQuery = sidebarSearchQuery.value || "";
    const scopedSearchQuery = sidebarTableSearchQueries.value[parent.id]?.trim() || "";
    const searchIsCurrent = () =>
      (sidebarSearchQuery.value || "") === globalSearchQuery &&
      (sidebarTableSearchQueries.value[parent.id]?.trim() || "") === scopedSearchQuery &&
      (loadMore.searchQuery === undefined ? options?.searchFilter === undefined || scopedSearchQuery === (searchFilter || "") : globalSearchQuery === loadMore.searchQuery);
    if (!searchIsCurrent()) return;
    return runTreeMetadataLoad(
      {
        kind: "object-group-page",
        connectionId: parentConnectionId,
        database: parent.database,
        schema: parent.schema,
        nodeKind: parent.type,
        objectTypes: objectTypesForScope,
        searchFilter,
        limit: loadMore.pageSize + 1,
        offset: loadMore.offset,
        ...(loadMore.objectType ? { extra: { objectType: loadMore.objectType } } : {}),
        sidebarDisplayMode: sidebarNavigationSettings(useSettingsStore().editorSettings, parentConnectionId).sidebarObjectDisplay,
        driverProfile: metadataDriverProfile(configForScope),
      },
      async () => {
        let load = beginTreeNodeLoad(node);
        // Parent writes must honor the parent's generation too — load-more begins on the
        // placeholder node, so a replaced/invalidated parent must reject the merge.
        const parentEpoch = treeNodeLoads.observe(parent.id);
        const cacheRevision = reusableTreeCacheRevision(parent);
        const pgIsCurrent = postgresTreeScopeGuard(parent);
        const cacheIsCurrent = () => pgIsCurrent() && (!isReusableTreeParent(parent) || cacheRevision === reusableTreeCacheRevision(parent));
        try {
          await ensureConnected(parentConnectionId);
          if (!searchIsCurrent()) return;
          load = reclaimTreeNodeLoad(load, node);
          if (loadMore.objectType === "INDEX") {
            if (!parentEpoch.isCurrent() || !load.isCurrent() || !searchIsCurrent()) return;
            const config = getConfig(parentConnectionId);
            const querySchema = parent.schema ?? parent.database;
            const page = await loadTablePageCheckingAnchor(loadMore.anchor, loadMore.offset, loadMore.pageSize, (offset, pageSize) =>
              loadPagedObjectGroupChildren({ node: parent, parentNodeId: parent.id, querySchema, effectiveSchema: connectionObjectTreeNodeSchema(config, parent.database, parent.schema), objectTypes: ["INDEX"], offset, pageSize, searchFilter, force: options?.force, simpleIndexes: true }),
            );
            const targetParent = treeNodeLoadRelatedTarget(load, parent);
            if (!targetParent || !parentEpoch.isCurrent() || !searchIsCurrent()) return;
            const replacedWindow = loadMore.anchor && page.firstAnchor !== loadMore.anchor;
            const currentChildren = (targetParent.children || []).filter((child) => child.loadMore?.objectType !== "INDEX" && !(replacedWindow && child.type === "index" && child.objectScope === "schema"));
            const mergedChildren = mergeLocatedTreeChildren(targetParent, currentChildren, page.children, parentConnectionId, parent.database);
            setChildren(targetParent, page.hasMore ? [...mergedChildren, buildLoadMoreNode(targetParent, page.nextOffset, loadMore.pageSize, page.nextAnchor, loadMore.searchFilter, "INDEX")] : mergedChildren);
            targetParent.objectCount = mergedChildren.filter((child) => child.type !== "load-more").length;
            return;
          }
          if (parent.type === "database" || parent.type === "schema" || parent.type === "linked-server-schema") {
            const parentDatabase = parent.database;
            if (!hasTreeNodeDatabaseContext(parent)) return;
            const config = getConfig(parentConnectionId);
            const querySchema = connectionObjectTreeQuerySchema(config, parentDatabase, parent.schema);
            const effectiveSchema = connectionObjectTreeNodeSchema(config, parentDatabase, parent.schema);
            const page = await loadTablePageCheckingAnchor(loadMore.anchor, loadMore.offset, loadMore.pageSize, (offset, pageSize) =>
              loadPagedSimpleTableChildren({
                nodeId: parent.schema ? `${parentConnectionId}:${parentDatabase}:${parent.schema}` : `${parentConnectionId}:${parentDatabase}`,
                connectionId: parentConnectionId,
                database: parentDatabase,
                querySchema,
                effectiveSchema,
                nonTableObjectTypes: config?.db_type === "oceanbase-oracle" && loadMore.searchQuery !== undefined ? sidebarObjectTypesForScope(config, parentDatabase, parent.schema).filter((type) => type !== "TABLE") : [],
                offset,
                pageSize,
                searchFilter,
                pagedSearch: !!searchFilter,
                force: options?.force,
              }),
            );
            const targetParent = treeNodeLoadRelatedTarget(load, parent);
            if (!targetParent || !parentEpoch.isCurrent() || !searchIsCurrent() || !cacheIsCurrent()) return;
            const currentChildren = withoutTableTreeLoadMoreNodes(targetParent.children);
            const mergedChildren = mergeTableTreePageChildren(currentChildren, page.children, parentConnectionId, parentDatabase);
            const nextChildren = page.hasMore ? appendTableTreeLoadMoreNode(mergedChildren, buildLoadMoreNode(targetParent, page.nextOffset, loadMore.pageSize, page.nextAnchor, loadMore.searchFilter), page.loadMoreParent) : mergedChildren;
            targetParent.objectCount = mergedChildren.length;
            setChildren(targetParent, nextChildren);
            if (!searchFilter) {
              await savePersistedTreeChildren(schemaCacheKey(parentConnectionId, parentDatabase, parent.schema || "", objectTreeCacheVersion(config, parentDatabase, parent.schema, "objects-simple-v9")), nextChildren, targetParent);
            }
            // 该分支只服务 simple 库/模式表列表；搜索分页结果不是全量，不能作为成员依据。
            if (!page.hasMore && !searchFilter) pruneTableVGroupStaleMembers(targetParent, nextChildren, true);
            const currentTargetParent = treeNodeLoadRelatedTarget(load, parent);
            if (currentTargetParent && parentEpoch.isCurrent() && cacheIsCurrent()) currentTargetParent.isExpanded = true;
            return;
          }
          const objectTypes = objectTypesForGroupNode(parent.type, effectiveDatabaseTypeForConnection(getConfig(parentConnectionId)));
          const parentNodeId = objectGroupRefreshParentId(parent);
          if (!objectTypes || !parentNodeId) return;

          const config = getConfig(parentConnectionId);
          const parentDatabase = parent.database;
          if (!hasTreeNodeDatabaseContext(parent)) return;
          const querySchema = connectionObjectTreeQuerySchema(config, parentDatabase, parent.schema);
          const effectiveSchema = connectionObjectTreeNodeSchema(config, parentDatabase, parent.schema);
          const wantsOnlyTablesOrViews = objectTypes.every((objectType) => objectType === "TABLE" || objectType === "VIEW" || objectType === "MATERIALIZED_VIEW");
          let mergedChildren: TreeNode[];
          let nextChildren: TreeNode[];
          if (wantsOnlyTablesOrViews) {
            const page = await loadTablePageCheckingAnchor(loadMore.anchor, loadMore.offset, loadMore.pageSize, (offset, pageSize) =>
              loadPagedTableGroupChildren({
                node: parent,
                parentNodeId,
                querySchema,
                effectiveSchema,
                objectTypes,
                offset,
                pageSize,
                searchFilter,
                pagedSearch: !!searchFilter,
                force: options?.force,
              }),
            );
            const targetParent = treeNodeLoadRelatedTarget(load, parent);
            if (!targetParent || !parentEpoch.isCurrent() || !searchIsCurrent() || !cacheIsCurrent()) return;
            const currentChildren = withoutTableTreeLoadMoreNodes(targetParent.children);
            mergedChildren = mergeTableTreePageChildren(currentChildren, page.children, parentConnectionId, parentDatabase);
            nextChildren = page.hasMore ? appendTableTreeLoadMoreNode(mergedChildren, buildLoadMoreNode(targetParent, page.nextOffset, loadMore.pageSize, page.nextAnchor, loadMore.searchFilter), page.loadMoreParent) : mergedChildren;
          } else {
            const page = await loadTablePageCheckingAnchor(loadMore.anchor, loadMore.offset, loadMore.pageSize, (offset, pageSize) =>
              loadPagedObjectGroupChildren({
                node: parent,
                parentNodeId,
                querySchema,
                effectiveSchema,
                objectTypes,
                offset,
                pageSize,
                searchFilter,
                force: options?.force,
              }),
            );
            const targetParent = treeNodeLoadRelatedTarget(load, parent);
            if (!targetParent || !parentEpoch.isCurrent() || !searchIsCurrent() || !cacheIsCurrent()) return;
            const currentChildren = withoutLoadMoreNodes(targetParent.children);
            mergedChildren = mergeLocatedTreeChildren(targetParent, currentChildren, page.children, parentConnectionId, parentDatabase);
            nextChildren = page.hasMore ? [...mergedChildren, buildLoadMoreNode(targetParent, page.nextOffset, loadMore.pageSize, page.nextAnchor, loadMore.searchFilter)] : mergedChildren;
            targetParent.objectCount = mergedChildren.length;
            setChildren(targetParent, nextChildren);
            if (!isSchemaIndexGroup(targetParent) && !searchFilter) {
              await savePersistedTreeChildren(objectGroupCacheKey(targetParent), nextChildren);
              // procedures/triggers 等对象组在此分支提前 return，回收必须在 return 前；
              // 非分组容器由 prune 内部的类别防护挡下。
              pruneTableVGroupStaleMembers(targetParent, nextChildren, tableVGroupKindOfContainerNode(parent) !== null);
            }
            const currentTargetParent = treeNodeLoadRelatedTarget(load, parent);
            if (currentTargetParent && parentEpoch.isCurrent() && cacheIsCurrent()) currentTargetParent.isExpanded = true;
            return;
          }
          const targetParent = treeNodeLoadRelatedTarget(load, parent);
          if (!targetParent || !parentEpoch.isCurrent() || !searchIsCurrent() || !cacheIsCurrent()) return;
          targetParent.objectCount = mergedChildren.length;
          setChildren(targetParent, nextChildren);
          if (!searchFilter) {
            await savePersistedTreeChildren(objectGroupCacheKey(targetParent), nextChildren, targetParent);
            if (!parentEpoch.isCurrent() || !searchIsCurrent() || !cacheIsCurrent()) return;
            // 各分组容器按自身类别回收完整列表的失效成员；分页中间态（含
            // load-more）由 prune 内部再挡一次。
            pruneTableVGroupStaleMembers(targetParent, nextChildren, tableVGroupKindOfContainerNode(parent) !== null);
          }
          const currentTargetParent = treeNodeLoadRelatedTarget(load, parent);
          if (currentTargetParent && parentEpoch.isCurrent() && cacheIsCurrent()) currentTargetParent.isExpanded = true;
        } catch (e) {
          if (!searchIsCurrent() || !parentEpoch.isCurrent() || !cacheIsCurrent()) return;
          recordMetadataLoadError(parentConnectionId, e, load);
          throw e;
        } finally {
          finishTreeNodeLoad(load);
        }
      },
      options,
    );
  }

  async function loadExtensions(connectionId: string, database: string, options?: LoadTreeOptions & { isCurrent?: () => boolean }) {
    const node = findNode(treeNodes.value, `${connectionId}:${database}:__extensions`);
    if (!node) return;
    let load = beginTreeNodeLoad(node);
    try {
      if (options?.connectedOnly) {
        if (!connectedIds.value.has(connectionId) || isConnectionClosedByUser(connectionId)) return;
      } else await ensureConnected(connectionId);
      load = reclaimTreeNodeLoad(load, node);
      if (options?.isCurrent?.() === false) return;
      if (node.objectCount !== undefined && useCachedChildren(node, options, load)) return;
      const extensions = await withMetadataLoadTimeout(connectionId, api.listExtensions(connectionId, database), "extensions");
      const children: TreeNode[] = extensions.map((ext) => ({
        id: `${node.id}:${ext.schema || ""}:${ext.name}`,
        label: ext.name,
        type: "extension" as const,
        connectionId,
        database,
        schema: ext.schema ?? undefined,
        comment: ext.comment ?? null,
        meta: ext,
        isExpanded: false,
      }));
      if (options?.isCurrent?.() === false) return;
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setChildren(targetNode, children);
      targetNode.oracleNavigationStatus = undefined;
      targetNode.objectCount = children.length;
      if (!options?.background) targetNode.isExpanded = true;
    } catch (e) {
      if (options?.isCurrent?.() === false) return;
      const targetNode = treeNodeLoadTarget(load);
      if (targetNode) {
        targetNode.oracleNavigationStatus = directoryNavigationError(e);
        targetNode.objectCount = undefined;
      }
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadTableForLocate(target: LocateTableTarget): Promise<boolean> {
    const config = getConfig(target.connectionId);
    if (!config) return false;
    return runTreeMetadataLoad(
      {
        kind: "locate-target",
        connectionId: target.connectionId,
        database: target.database,
        schema: target.schema,
        tableName: target.tableName,
        searchFilter: target.tableName,
        limit: sidebarObjectGroupPageSize() + 1,
        offset: 0,
        sidebarDisplayMode: sidebarNavigationSettings(useSettingsStore().editorSettings, target.connectionId).sidebarObjectDisplay,
        driverProfile: metadataDriverProfile(config),
        extra: target.catalog ? { catalog: target.catalog } : undefined,
      },
      async () => {
        await ensureConnected(target.connectionId);

        if (target.catalog) {
          const parent = findDatabaseTreeNode(treeNodes.value, target.connectionId, target.database, target.catalog);
          if (!parent) return false;
          let load = beginTreeNodeLoad(parent);
          try {
            load = reclaimTreeNodeLoad(load, parent);
            const tables = await withMetadataLoadTimeout(target.connectionId, listTablesWithOptionalTableNameFilter(target.connectionId, target.database, "", target.tableName, undefined, undefined, undefined, target.catalog), "tables");
            const current = treeNodeLoadTarget(load);
            if (!current) return false;
            const children = buildTableTreeNodes({ nodeId: current.id, connectionId: target.connectionId, database: target.database, catalog: target.catalog, tables });
            setChildren(current, mergeLocatedTreeChildren(current, current.children ?? [], children, target.connectionId, target.database));
            current.isExpanded = true;
            return children.length > 0;
          } finally {
            finishTreeNodeLoad(load);
          }
        }

        const pageSize = sidebarObjectGroupPageSize();
        const simpleObjectDisplay = sidebarNavigationSettings(useSettingsStore().editorSettings, target.connectionId).sidebarObjectDisplay === "simple";
        // A query tab can reach locate without a schema (a toolbar "new query" tab,
        // or a reopened .sql file), and on a schema tree the table then lives under
        // one of the database's schema nodes. Resolve the schema per node instead of
        // guessing a single one for the whole database: the old `schema || database`
        // guess matched nothing at all (issue #7648), and a single resolved schema
        // would merge one schema's tables into every other schema's node.
        const schemaForNode = (nodeSchema?: string) => target.schema ?? nodeSchema;
        let loaded = false;

        const canonicalGroups = usesNativeRelationalDirectory(config)
          ? findTreeNodes(
              treeNodes.value,
              (node) =>
                ["group-tables", "group-dolt-system-tables", "group-views", "group-materialized-views"].includes(node.type) &&
                node.connectionId === target.connectionId &&
                sameSidebarObjectName(node.database, target.database) &&
                (!target.schema || sameSidebarObjectName(node.schema, target.schema)) &&
                !node.linkedServer,
            )
          : [];
        if (simpleObjectDisplay && !canonicalGroups.length) {
          const schemaParents = target.schema
            ? [
                findNode(treeNodes.value, `${target.connectionId}:${target.database}:${target.schema}`) ??
                  findTreeNodes(treeNodes.value, (node) => node.type === "schema" && node.connectionId === target.connectionId && sameSidebarObjectName(node.database, target.database) && sameSidebarObjectName(node.schema || node.label, target.schema))[0],
              ]
            : findTreeNodes(treeNodes.value, (node) => node.type === "schema" && node.connectionId === target.connectionId && sameSidebarObjectName(node.database, target.database));
          const parents = schemaParents.filter((node): node is TreeNode => !!node);
          if (!parents.length) {
            const databaseParent = target.schema ? null : findNode(treeNodes.value, `${target.connectionId}:${target.database}`);
            if (databaseParent) parents.push(databaseParent);
          }
          if (!parents.length) return false;

          for (const parent of parents) {
            const parentSchema = schemaForNode(parent.type === "schema" ? (parent.schema ?? parent.label) : undefined);
            let load = beginTreeNodeLoad(parent);
            try {
              load = reclaimTreeNodeLoad(load, parent);
              const page = await loadPagedSimpleTableChildren({
                nodeId: parent.id,
                connectionId: target.connectionId,
                database: target.database,
                querySchema: connectionObjectTreeQuerySchema(config, target.database, parentSchema),
                effectiveSchema: connectionObjectTreeNodeSchema(config, target.database, parentSchema),
                nonTableObjectTypes: [],
                offset: 0,
                pageSize,
                searchFilter: target.tableName,
                force: false,
              });
              if (!page.children.length) continue;
              const targetParent = treeNodeLoadTarget(load);
              if (!targetParent) continue;
              const currentChildren = withoutLoadMoreNodes(targetParent.children);
              const loadMoreNodes = (targetParent.children || []).filter((child) => child.type === "load-more");
              const mergedChildren = mergeLocatedTreeChildren(targetParent, currentChildren, page.children, target.connectionId, target.database);
              setChildren(targetParent, [...mergedChildren, ...loadMoreNodes]);
              targetParent.objectCount = Math.max(targetParent.objectCount ?? currentChildren.length, mergedChildren.length);
              targetParent.isExpanded = true;
              loaded = true;
            } finally {
              finishTreeNodeLoad(load);
            }
          }

          return loaded;
        }

        const matchingGroups = findTreeNodes(treeNodes.value, (node) => {
          return (
            (node.type === "group-tables" || node.type === "group-dolt-system-tables" || node.type === "group-views" || node.type === "group-materialized-views") &&
            node.connectionId === target.connectionId &&
            sameSidebarObjectName(node.database, target.database) &&
            (!target.schema || sameSidebarObjectName(node.schema, target.schema))
          );
        });

        for (const group of matchingGroups) {
          const objectTypes = objectTypesForGroupNode(group.type);
          const parentNodeId = objectGroupRefreshParentId(group);
          if (!objectTypes || !parentNodeId) continue;
          const canonical = canonicalGroups.includes(group);
          if (canonical) {
            if (findTreeNodes(group.children ?? [], (node) => ["table", "view", "materialized_view"].includes(node.type) && sameSidebarObjectName(node.objectName ?? node.label, target.tableName)).length) {
              group.isExpanded = true;
              loaded = true;
              continue;
            }
            if (completeRelationalDirectoryObjects(group, objectTypes) !== undefined) continue;
          }
          const epoch = treeNodeLoads.observe(group.id);
          let load = canonical ? undefined : beginTreeNodeLoad(group);
          try {
            if (load) load = reclaimTreeNodeLoad(load, group);
            const groupSchema = schemaForNode(group.schema);
            const page = await loadPagedTableGroupChildren({
              node: group,
              parentNodeId,
              querySchema: connectionObjectTreeQuerySchema(config, group.database || target.database, groupSchema),
              effectiveSchema: connectionObjectTreeNodeSchema(config, group.database || target.database, groupSchema),
              objectTypes,
              offset: 0,
              pageSize,
              searchFilter: target.tableName,
              force: false,
            });
            if (!page.children.length) continue;

            const targetGroup = load ? treeNodeLoadTarget(load) : epoch.isCurrent() && treeNodeInSidebarTree(group);
            if (!targetGroup) continue;
            if (canonical && completeRelationalDirectoryObjects(group, objectTypes) !== undefined) {
              loaded ||= findTreeNodes(targetGroup.children ?? [], (node) => ["table", "view", "materialized_view"].includes(node.type) && sameSidebarObjectName(node.objectName ?? node.label, target.tableName)).length > 0;
              continue;
            }
            const currentChildren = withoutLoadMoreNodes(targetGroup.children);
            const loadMoreNodes = (targetGroup.children || []).filter((child) => child.type === "load-more");
            const mergedChildren = mergeLocatedTreeChildren(targetGroup, currentChildren, page.children, target.connectionId, target.database);
            setChildren(targetGroup, [...mergedChildren, ...loadMoreNodes]);
            targetGroup.objectCount = canonical ? undefined : Math.max(targetGroup.objectCount ?? currentChildren.length, mergedChildren.length);
            if (canonical) targetGroup.oracleNavigationStatus = { kind: "unknown", reason: "" };
            targetGroup.isExpanded = true;
            loaded = true;
          } finally {
            if (load) finishTreeNodeLoad(load);
          }
        }

        return loaded;
      },
    );
  }

  async function loadAllObjectGroupChildren(parent: TreeNode, initialLoadOptions?: LoadTreeOptions) {
    if (!parent.connectionId || !hasTreeNodeDatabaseContext(parent)) return;
    if (!objectTypesForGroupNode(parent.type) || parent.tableName) return;
    const liveParent = treeNodeInSidebarTree(parent);
    if (!liveParent) return;
    const tdengine = isTdengineTableGroup(liveParent);
    const postgres = isPostgresTreeParent(liveParent);
    const searchQuery = sidebarSearchQuery.value || "";
    const scopedSearchQuery = sidebarTableSearchQueries.value[liveParent.id]?.trim() || "";
    if (tdengine && scopedSearchQuery) return;
    const searchIsCurrent = () => (sidebarSearchQuery.value || "") === searchQuery && (sidebarTableSearchQueries.value[liveParent.id]?.trim() || "") === scopedSearchQuery;
    let forcePages = false;
    if (initialLoadOptions?.force || !isTreeNodeChildrenLoaded(liveParent.id) || filteredObjectGroupChildrenIds.has(liveParent.id)) {
      let cacheHit = false;
      // Do not use the generic first-page hydration path here: it unconditionally
      // starts a background refresh, racing the full/partial snapshot's drain.
      const canReuseCache =
        tdengine &&
        shouldAutoLoadAllTableGroupChildren(liveParent, initialLoadOptions) &&
        !initialLoadOptions?.force &&
        !filteredObjectGroupChildrenIds.has(liveParent.id) &&
        connectedIds.value.has(parent.connectionId) &&
        !scopedSearchQuery &&
        !activeTableNameFilterForScope({
          connectionId: liveParent.connectionId,
          database: liveParent.database,
          schema: liveParent.schema,
          nodeKind: liveParent.type,
          catalog: liveParent.catalog,
        });
      if (canReuseCache) {
        const cacheKey = objectGroupCacheKey(liveParent);
        const revision = reusableTreeCacheRevision(liveParent);
        const configFingerprint = connectionConfigFingerprint(getConfig(parent.connectionId)!);
        const cacheLoad = beginTreeNodeLoad(liveParent);
        const isCurrent = () => {
          const config = getConfig(parent.connectionId!);
          return (
            !!config &&
            connectionConfigFingerprint(config) === configFingerprint &&
            shouldAutoLoadAllTableGroupChildren(liveParent, initialLoadOptions) &&
            searchIsCurrent() &&
            revision === reusableTreeCacheRevision(liveParent) &&
            tableNameFilterRevisionMatches(initialLoadOptions) &&
            !activeTableNameFilterForScope({ connectionId: liveParent.connectionId, database: liveParent.database, schema: liveParent.schema, nodeKind: liveParent.type, catalog: liveParent.catalog })
          );
        };
        try {
          await reusableTreeCacheWrites.get(cacheKey);
          if (!treeNodeLoadTarget(cacheLoad) || !isCurrent()) return;
          if ((reusableTreeCacheSavedRevisions.get(cacheKey) ?? 0) === revision) {
            cacheHit = (await loadPersistedTreeChildren(liveParent, cacheKey, cacheLoad, { freshOnly: true, isCurrent, acceptChildren: (children) => isReusableTreeSnapshot(liveParent, children) })).hit;
          }
          // A cancelled/superseded cache miss must not fall through and restart
          // page zero, or re-expand a node the user collapsed while awaiting I/O.
          if (!treeNodeLoadTarget(cacheLoad) || !isCurrent()) return;
          if (cacheHit) forgetFilteredObjectGroupChildren(liveParent.id);
        } finally {
          finishTreeNodeLoad(cacheLoad);
        }
      }
      if (!cacheHit) {
        if (tdengine) {
          // A controlled reload must not mix a fresh first page with old cached
          // later pages, nor allow a previously-started save to revive old data.
          invalidateMetadataCaches({ connectionId: parent.connectionId, database: parent.database });
          forcePages = true;
        }
        let isPreparedPageCurrent: (() => boolean) | undefined;
        await loadObjectGroupFirstPage(liveParent, {
          ...initialLoadOptions,
          force: postgres ? initialLoadOptions?.force : true,
          searchFilter: "",
          expectedSidebarSearchQuery: tdengine ? searchQuery : initialLoadOptions?.expectedSidebarSearchQuery,
          allowGlobalSearchMismatch: true,
          onChildrenApplied: (targetNode) => {
            const epoch = treeNodeLoads.observe(targetNode.id);
            const revision = reusableTreeCacheRevision(targetNode);
            isPreparedPageCurrent = () => epoch.isCurrent() && (!(tdengine || postgres) || (searchIsCurrent() && revision === reusableTreeCacheRevision(targetNode)));
          },
        });
        if (!isPreparedPageCurrent?.()) return;
      }
    }

    const refreshedParent = treeNodeInSidebarTree(parent);
    if (!refreshedParent) return;
    const load = beginTreeNodeLoad(refreshedParent);
    const cacheRevision = reusableTreeCacheRevision(refreshedParent);
    const pgIsCurrent = postgresTreeScopeGuard(refreshedParent);
    try {
      const liveParent = treeNodeLoadTarget(load);
      if (!liveParent) return;

      let loadMoreNode = findTreeNodes(liveParent.children ?? [], (child) => child.type === "load-more")[0];
      while (loadMoreNode?.loadMore) {
        await loadMoreObjectGroupChildren(loadMoreNode, { searchFilter: "", force: forcePages });
        if (!load.isCurrent() || !pgIsCurrent() || ((tdengine || postgres) && (!searchIsCurrent() || cacheRevision !== reusableTreeCacheRevision(refreshedParent)))) return;
        const currentParent = treeNodeLoadTarget(load);
        if (!currentParent) return;
        loadMoreNode = findTreeNodes(currentParent.children ?? [], (child) => child.type === "load-more")[0];
      }
      const finishedParent = treeNodeLoadTarget(load);
      if (finishedParent) finishedParent.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(refreshedParent.connectionId!, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  function setSidebarTableSearchQuery(parentNodeId: string, query: string) {
    const normalized = query.trim();
    const next = { ...sidebarTableSearchQueries.value };
    if (normalized) {
      next[parentNodeId] = query;
    } else {
      delete next[parentNodeId];
    }
    sidebarTableSearchQueries.value = next;
  }

  async function refreshSidebarTableSearch(parentNodeId: string) {
    const parent = findNode(treeNodes.value, parentNodeId);
    if (!parent?.connectionId || !hasTreeNodeDatabaseContext(parent)) return;
    // 与 refreshSidebarTableSearchIndex 同一契约：表名搜索（本函数是远程搜索/开关切换
    // 路径）不得把用户在侧栏显式关闭的连接连回来。
    if (isConnectionClosedByUser(parent.connectionId)) return;

    const searchFilter = sidebarTableSearchQueries.value[parentNodeId]?.trim() || "";
    const options: LoadTreeOptions = {
      force: true,
      searchFilter: searchFilter || undefined,
      sidebarTableSearchParentId: parentNodeId,
      expectedSidebarTableSearchQuery: searchFilter,
    };

    if (parent.type === "group-tables") {
      await loadObjectGroupChildren(parent, options);
      return;
    }

    if (parent.type === "database" || parent.type === "schema" || parent.type === "linked-server-schema") {
      await loadTables(parent.connectionId, parent.database, parent.schema, options);
    }
  }

  function normalizedObjectTreeKind(type: string): DatabaseObjectTreeKind {
    return normalizeSidebarObjectKind(type);
  }

  // TDengine super tables load their child tables on demand (see
  // loadsChildTablesOnDemand). A loaded group (old agents that ignore the roots-only
  // request) already carries its children and is left alone.
  function isLazyChildTableParent(node: TreeNode): boolean {
    return node.type === "table" && !!node.connectionId && loadsChildTablesOnDemand(getConfig(node.connectionId)) && isTdengineStableTableType(node.tableType);
  }

  function isLazyChildTableGroup(node: TreeNode): boolean {
    return node.type === "group-partitions" && !!node.connectionId && !!node.tableName && loadsChildTablesOnDemand(getConfig(node.connectionId));
  }

  function buildLazyChildTableGroup(parent: TreeNode): TreeNode {
    return {
      id: `${parent.id}:__partitions`,
      label: "tree.childTables",
      type: "group-partitions",
      connectionId: parent.connectionId,
      database: parent.database,
      schema: parent.schema,
      catalog: parent.catalog,
      tableName: parent.label,
      isExpanded: true,
      children: [],
    };
  }

  // Loads one page of a super table's child tables into its group node. The first
  // page replaces the group's children; later pages (offset > 0) append to them.
  async function loadTableChildTables(groupId: string, offset = 0, pageSize = sidebarObjectGroupPageSize()) {
    const group = findNode(treeNodes.value, groupId);
    if (!group || !isLazyChildTableGroup(group) || !group.connectionId || !hasTreeNodeDatabaseContext(group)) return;
    const parentId = groupId.endsWith(":__partitions") ? groupId.slice(0, -":__partitions".length) : undefined;
    const parent = parentId ? findNode(treeNodes.value, parentId) : null;
    const parentName = group.tableName!;
    // Child ids share the table-list id scheme: parent id minus its own name.
    const childIdBase = parent && parent.id.endsWith(`:${parent.label}`) ? parent.id.slice(0, -(parent.label.length + 1)) : (parentId ?? group.id);
    const connectionId = group.connectionId;
    const config = getConfig(connectionId);
    let load = beginTreeNodeLoad(group);
    try {
      await ensureConnected(connectionId);
      load = reclaimTreeNodeLoad(load, group);
      const tables = await api.listTableChildren(connectionId, group.database, connectionObjectTreeQuerySchema(config, group.database, group.schema), parentName, pageSize + 1, offset);
      const target = treeNodeLoadTarget(load);
      if (!target) return;
      const hasMore = tables.length > pageSize;
      const pageTables = hasMore ? tables.slice(0, pageSize) : tables;
      const incoming = buildTableTreeNodes({ nodeId: childIdBase, connectionId, database: group.database, schema: group.schema, catalog: group.catalog, tables: pageTables });
      const merged = [...(offset > 0 ? withoutLoadMoreNodes(target.children) : []), ...incoming];
      if (!merged.length) {
        // A super table without child tables has nothing to show under it.
        const owner = parentId ? findNode(treeNodes.value, parentId) : null;
        if (owner) {
          owner.children = (owner.children ?? []).filter((child) => child.id !== group.id);
          owner.hiddenChildren = (owner.hiddenChildren ?? []).filter((child) => child.id !== group.id);
        }
        return;
      }
      setChildren(target, hasMore ? [...merged, buildLoadMoreNode(target, offset + pageTables.length, pageSize)] : merged);
      // A partial page has no known total; the load-more row stands in for the rest.
      target.objectCount = hasMore ? undefined : merged.length;
      target.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadTableGroups(connectionId: string, database: string, table: string, schema?: string, nodeId?: string, catalog?: string) {
    const parentId = nodeId ?? (schema ? `${connectionId}:${database}:${schema}:${table}` : `${connectionId}:${database}:${table}`);
    const node = findTableDetailNode(parentId, connectionId, database, schema, catalog);
    if (!node) return;
    let load = beginTreeNodeLoad(node);

    try {
      const lazyChildGroup = isLazyChildTableParent(node) && tablePartitionGroups(node).length === 0 ? buildLazyChildTableGroup(node) : undefined;
      const children: TreeNode[] = [
        ...tablePartitionGroups(node),
        ...(lazyChildGroup ? [lazyChildGroup] : []),
        {
          id: `${parentId}:__columns`,
          label: "tree.columns",
          type: "group-columns",
          connectionId,
          database,
          schema,
          catalog,
          tableName: table,
          isExpanded: false,
          children: [],
        },
      ];

      const config = getConfig(connectionId);
      const effectiveDbType = effectiveDatabaseTypeForConnection(config);
      const metadataCapabilities = getTableMetadataCapabilities(effectiveDbType);
      const isXugu = effectiveDbType === "xugu";
      const supportsXuguChildMetadata = isXugu && node.type === "table" && (await supportsXuguTableChildMetadata());
      load = reclaimTreeNodeLoad(load, node);
      if (supportsXuguChildMetadata) {
        children.push({
          id: `${parentId}:__constraints`,
          label: "tree.constraints",
          type: "group-constraints",
          connectionId,
          database,
          schema,
          catalog,
          tableName: table,
          isExpanded: false,
          children: [],
        });
      }
      const isMongoView = node.type === "mongo-collection" && mongoCollectionKindFromNode(node) === "view";
      if ((node.type === "table" || node.type === "mongo-collection") && !isMongoView && !parseSqlServerLinkedSchema(schema)) {
        if (metadataCapabilities.indexes && !isXugu) {
          children.push({
            id: `${parentId}:__indexes`,
            label: "tree.indexes",
            type: "group-indexes",
            connectionId,
            database,
            schema,
            catalog,
            tableName: table,
            // Keep the Mongo collection kind available to index actions so
            // views do not offer unsupported index creation or deletion.
            meta: node.type === "mongo-collection" ? node.meta : undefined,
            isExpanded: false,
            children: [],
          });
        }
      }
      if (node.type === "table" && !parseSqlServerLinkedSchema(schema)) {
        if (metadataCapabilities.foreignKeys) {
          children.push({
            id: `${parentId}:__fkeys`,
            label: "tree.foreignKeys",
            type: "group-fkeys",
            connectionId,
            database,
            schema,
            catalog,
            tableName: table,
            isExpanded: false,
            children: [],
          });
        }
        if (metadataCapabilities.triggers) {
          children.push({
            id: `${parentId}:__triggers`,
            label: "tree.triggers",
            type: "group-triggers",
            connectionId,
            database,
            schema,
            catalog,
            tableName: table,
            isExpanded: false,
            children: [],
          });
        }
        if (isXugu) {
          if (metadataCapabilities.indexes) {
            children.push({
              id: `${parentId}:__indexes`,
              label: "tree.indexes",
              type: "group-indexes",
              connectionId,
              database,
              schema,
              catalog,
              tableName: table,
              isExpanded: false,
              children: [],
            });
          }
        }
        const supportsLegacyPartitionGroups = supportsXuguChildMetadata || effectiveDbType === "oceanbase-oracle";
        if (supportsLegacyPartitionGroups || supportsMysqlTablePartitions(config)) {
          children.push({
            id: `${parentId}:__table-partitions`,
            label: "tree.partitions",
            type: "group-table-partitions",
            connectionId,
            database,
            schema,
            catalog,
            tableName: table,
            isExpanded: false,
            children: [],
          });
        }
        if (supportsLegacyPartitionGroups) {
          children.push({
            id: `${parentId}:__table-subpartitions`,
            label: "tree.subpartitions",
            type: "group-table-subpartitions",
            connectionId,
            database,
            schema,
            catalog,
            tableName: table,
            isExpanded: false,
            children: [],
          });
        }
      }

      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setTableDetailChildren(targetNode, children);
      if (lazyChildGroup) syncTablePartitionGroups(targetNode);
      targetNode.isExpanded = true;
      // Errors are recorded by the child load itself; the table's own groups stay usable.
      if (lazyChildGroup) await loadTableChildTables(lazyChildGroup.id).catch(() => undefined);
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadColumns(connectionId: string, database: string, table: string, schema?: string, nodeId?: string, catalog?: string, options?: { preserveExpansion?: boolean }) {
    const parentId = nodeId ?? (schema ? `${connectionId}:${database}:${schema}:${table}:__columns` : `${connectionId}:${database}:${table}:__columns`);
    const node = findTableDetailNode(parentId, connectionId, database, schema, catalog);
    if (!node) return;

    const load = beginTreeNodeLoad(node);
    try {
      if (effectiveDatabaseTypeForConnection(getConfig(connectionId)) === "mongodb") {
        const fields = await listMongoCompletionFields(connectionId, database, table);
        const targetNode = treeNodeLoadTarget(load);
        if (!targetNode) return;
        setLoadedTableMetadataChildren(
          targetNode,
          fields.map((field) => {
            const column = {
              name: field.name,
              data_type: field.type || "unknown",
              is_nullable: true,
              column_default: null,
              is_primary_key: field.name === "_id",
              extra: "sampled",
            };
            return {
              id: `${parentId}:${field.name}`,
              label: `${field.name} (${column.data_type})`,
              type: "column" as const,
              connectionId,
              database,
              tableName: table,
              meta: column,
            };
          }),
        );
        if (!options?.preserveExpansion) targetNode.isExpanded = true;
        return;
      }
      const querySchema = metadataQuerySchema(connectionId, database, schema);
      const connConfig = getConfig(connectionId);
      const databaseType = effectiveDatabaseTypeForConnection(connConfig);
      const columns =
        isOracleCompletionDatabase(databaseType) && querySchema
          ? (await loadTableColumns({ connectionId, database, schema: querySchema, tableName: table, databaseType, catalog, driverProfile: connConfig?.driver_profile, force: true })).columns
          : await api.getColumns(connectionId, database, querySchema, table, catalog);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      const isGaussdbM = databaseType === "gaussdb" && connConfig?.driver_profile?.toLowerCase() === "gaussdb-m";
      const columnNodes: TreeNode[] = columns.map((col) => ({
        id: `${parentId}:${col.name}`,
        label: `${col.name} (${isGaussdbM ? gaussdbMTypeDisplayName(col.data_type) : displayColumnDataType(connConfig?.db_type, col.data_type)})`,
        type: "column",
        connectionId,
        database,
        schema,
        catalog: catalog || targetNode.catalog,
        tableName: table,
        meta: col,
        columnIndexKind: col.is_primary_key ? "primary" : undefined,
      }));
      setLoadedTableMetadataChildren(targetNode, columnNodes);
      if (!options?.preserveExpansion) targetNode.isExpanded = true;

      if (databaseType && columns.length && getTableMetadataCapabilities(databaseType).indexes) {
        void loadTableIndexes({ connectionId, database, schema: querySchema, catalog, tableName: table, databaseType, driverProfile: connConfig?.driver_profile })
          .then((indexes) => {
            const current = treeNodeLoadTarget(load);
            if (!current || !indexes.length) return;
            const indexByName = buildColumnIndexMap(indexes);
            const indexedColumns = columnNodes.map((node, index) => {
              const indexKind = node.columnIndexKind ?? indexByName.get(columnIndexNameKey(columns[index].name));
              return indexKind && indexKind !== "none" ? { ...node, columnIndexKind: indexKind } : node;
            });
            setLoadedTableMetadataChildren(current, indexedColumns);
          })
          .catch(() => {
            // Index visibility and permissions vary. The column list is already usable.
          });
      }
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadIndexes(connectionId: string, database: string, table: string, schema?: string, nodeId?: string, catalog?: string) {
    const parentId = nodeId ?? (schema ? `${connectionId}:${database}:${schema}:${table}:__indexes` : `${connectionId}:${database}:${table}:__indexes`);
    const node = findTableDetailNode(parentId, connectionId, database, schema, catalog);
    if (!node) return;

    const load = beginTreeNodeLoad(node);
    try {
      const effectiveDbType = effectiveDatabaseTypeForConnection(getConfig(connectionId));
      const metadataCapabilities = getTableMetadataCapabilities(effectiveDbType);
      const isMongoView = effectiveDbType === "mongodb" && node.type === "group-indexes" && mongoCollectionKindFromNode(node) === "view";
      if (!metadataCapabilities.indexes || isMongoView) {
        const targetNode = treeNodeLoadTarget(load);
        if (!targetNode) return;
        setLoadedTableMetadataChildren(targetNode, []);
        targetNode.isExpanded = true;
        return;
      }
      const querySchema = metadataQuerySchema(connectionId, database, schema);
      const indexes = await api.listIndexes(connectionId, database, querySchema, table, catalog);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      const mongoCollectionKind = effectiveDbType === "mongodb" && targetNode.type === "group-indexes" ? mongoCollectionKindFromNode(targetNode) : undefined;
      setLoadedTableMetadataChildren(
        targetNode,
        indexes.map((idx) => ({
          id: `${parentId}:${idx.name}`,
          label: `${idx.name} (${idx.columns.join(", ")})`,
          type: "index" as const,
          connectionId,
          database,
          schema,
          tableName: table,
          meta: mongoCollectionKind ? { ...idx, collectionKind: mongoCollectionKind } : idx,
        })),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadForeignKeys(connectionId: string, database: string, table: string, schema?: string, nodeId?: string, catalog?: string) {
    const parentId = nodeId ?? (schema ? `${connectionId}:${database}:${schema}:${table}:__fkeys` : `${connectionId}:${database}:${table}:__fkeys`);
    const node = findTableDetailNode(parentId, connectionId, database, schema, catalog);
    if (!node) return;

    const load = beginTreeNodeLoad(node);
    try {
      const metadataCapabilities = getTableMetadataCapabilities(effectiveDatabaseTypeForConnection(getConfig(connectionId)));
      if (!metadataCapabilities.foreignKeys) {
        const targetNode = treeNodeLoadTarget(load);
        if (!targetNode) return;
        setLoadedTableMetadataChildren(targetNode, []);
        targetNode.isExpanded = true;
        return;
      }
      const querySchema = metadataQuerySchema(connectionId, database, schema);
      const revision = completionCacheRevision(connectionId, database);
      const fkeys = await api.listForeignKeys(connectionId, database, querySchema, table, catalog);
      if (revision === completionCacheRevision(connectionId, database)) {
        const cacheKey = completionForeignKeysKey(connectionId, database, table, schema, catalog);
        completionForeignKeysCache.value[cacheKey] = fkeys;
        evictOldestCacheEntries(completionForeignKeysCache.value, COMPLETION_CACHE_MAX);
        indexCompletionForeignKeys(connectionId, database, table, schema, sqlCompletionForeignKeys(fkeys), catalog);
      }
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setLoadedTableMetadataChildren(
        targetNode,
        fkeys.map((fk) => ({
          id: `${parentId}:${fk.name}`,
          label: `${fk.column} → ${fk.ref_table}.${fk.ref_column}`,
          type: "fkey" as const,
          connectionId,
          database,
          schema,
          tableName: table,
          meta: fk,
        })),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadTriggers(connectionId: string, database: string, table: string, schema?: string, nodeId?: string, catalog?: string) {
    const parentId = nodeId ?? (schema ? `${connectionId}:${database}:${schema}:${table}:__triggers` : `${connectionId}:${database}:${table}:__triggers`);
    const node = findTableDetailNode(parentId, connectionId, database, schema, catalog);
    if (!node) return;

    const load = beginTreeNodeLoad(node);
    try {
      const metadataCapabilities = getTableMetadataCapabilities(effectiveDatabaseTypeForConnection(getConfig(connectionId)));
      if (!metadataCapabilities.triggers) {
        const targetNode = treeNodeLoadTarget(load);
        if (!targetNode) return;
        setLoadedTableMetadataChildren(targetNode, []);
        targetNode.isExpanded = true;
        return;
      }
      const querySchema = metadataQuerySchema(connectionId, database, schema);
      const readOptions = triggerObjectReadOptions(connectionId, undefined, catalog);
      const triggers = readOptions ? await api.listTriggers(connectionId, database, querySchema, table, catalog, readOptions) : await api.listTriggers(connectionId, database, querySchema, table, catalog);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      const isXugu = effectiveDatabaseTypeForConnection(getConfig(connectionId)) === "xugu";
      setLoadedTableMetadataChildren(
        targetNode,
        triggers.map((tr) => {
          const exact = exactOracleTriggerMetadata(tr);
          const parent = exact && (exact.scope === "TABLE" || exact.scope === "VIEW") ? exact.parent : undefined;
          const xuguDetails = isXugu ? [tr.timing, tr.event, tr.level, tr.enabled === false ? i18n.global.t("objects.disabled") : null, tr.valid === false ? i18n.global.t("objects.invalid") : null].filter(Boolean).join(" · ") : `${tr.timing} ${tr.event}`;
          return {
            id: `${parentId}:${exact ? oracleTriggerIdentityKey(exact, catalog) : tr.name}`,
            label: `${tr.name} (${xuguDetails})`,
            objectName: tr.name,
            type: "trigger" as const,
            connectionId,
            database,
            schema: exact?.owner ?? schema,
            catalog,
            parentSchema: exact ? parent?.owner : undefined,
            parentName: exact ? parent?.name : undefined,
            parentType: parent?.objectType === "VIEW" ? "view" : parent?.objectType === "TABLE" ? "table" : undefined,
            tableName: exact ? parent?.name : table,
            comment: isXugu ? tr.comment : undefined,
            valid: isXugu || exact ? tr.valid : undefined,
            meta: tr,
          };
        }),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadConstraints(connectionId: string, database: string, table: string, schema?: string, nodeId?: string, catalog?: string) {
    const parentId = nodeId ?? `${connectionId}:${database}:${schema || ""}:${table}:__constraints`;
    const node = findTableDetailNode(parentId, connectionId, database, schema, catalog);
    if (!node) return;
    const load = beginTreeNodeLoad(node);
    try {
      const constraints = await api.listConstraints(connectionId, database, metadataQuerySchema(connectionId, database, schema), table, catalog);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setLoadedTableMetadataChildren(
        targetNode,
        constraints.map((constraint) => ({
          id: `${parentId}:${constraint.name}`,
          label: `${constraint.name} (${constraint.constraint_type})${constraint.valid ? "" : " · INVALID"}`,
          type: "constraint" as const,
          connectionId,
          database,
          schema,
          tableName: table,
          meta: constraint,
        })),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadPartitions(connectionId: string, database: string, table: string, schema?: string, nodeId?: string, catalog?: string) {
    const parentId = nodeId ?? `${connectionId}:${database}:${schema || ""}:${table}:__table-partitions`;
    const node = findTableDetailNode(parentId, connectionId, database, schema, catalog);
    if (!node) return;
    const load = beginTreeNodeLoad(node);
    try {
      const partitions = await api.listPartitions(connectionId, database, metadataQuerySchema(connectionId, database, schema), table, catalog);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setLoadedTableMetadataChildren(
        targetNode,
        partitions.map((partition) => ({
          id: `${parentId}:${partition.name}`,
          label: `${partition.name} (${partition.partition_type}${partition.value ? `: ${partition.value}` : ""})`,
          type: "partition" as const,
          connectionId,
          database,
          schema,
          tableName: table,
          meta: partition,
        })),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadSubpartitions(connectionId: string, database: string, table: string, schema?: string, nodeId?: string, catalog?: string) {
    const parentId = nodeId ?? `${connectionId}:${database}:${schema || ""}:${table}:__table-subpartitions`;
    const node = findTableDetailNode(parentId, connectionId, database, schema, catalog);
    if (!node) return;
    const load = beginTreeNodeLoad(node);
    try {
      const partitions = await api.listSubpartitions(connectionId, database, metadataQuerySchema(connectionId, database, schema), table, catalog);
      const targetNode = treeNodeLoadTarget(load);
      if (!targetNode) return;
      setLoadedTableMetadataChildren(
        targetNode,
        partitions.map((partition) => ({
          id: `${parentId}:${partition.name}`,
          label: `${partition.name} (${partition.partition_type}${partition.value ? `: ${partition.value}` : ""})`,
          type: "subpartition" as const,
          connectionId,
          database,
          schema,
          tableName: table,
          meta: partition,
        })),
      );
      targetNode.isExpanded = true;
    } catch (e) {
      recordMetadataLoadError(connectionId, e, load);
      throw e;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  function collectExpandedNodeIds(nodes: TreeNode[], ids = new Set<string>()): Set<string> {
    for (const node of nodes) {
      if (node.isExpanded) ids.add(node.id);
      if (node.children) collectExpandedNodeIds(node.children, ids);
    }
    return ids;
  }

  async function loadTreeNodeChildren(node: TreeNode, options?: LoadTreeOptions): Promise<void> {
    if (options?.sidebarSearch) {
      return withSidebarSearchLoad(node.connectionId, () => loadTreeNodeChildren(node, { ...options, sidebarSearch: false }));
    }
    if (node.type === "connection" && node.connectionId) {
      const config = getConfig(node.connectionId);
      if (config?.db_type === "redis") {
        await loadRedisDatabases(node.connectionId);
      } else if (config?.db_type === "etcd") {
        await loadEtcdRoot(node.connectionId);
      } else if (config?.db_type === "zookeeper") {
        await loadZooKeeperRoot(node.connectionId);
      } else if (config?.db_type === "consul") {
        await loadConsulRoot(node.connectionId);
      } else if (config?.db_type === "mongodb") {
        await loadMongoDatabases(node.connectionId);
      } else if (config?.db_type === "dynamodb") {
        await loadDynamoDbTables(node.connectionId);
      } else if (config?.db_type === "elasticsearch" || config?.db_type === "easysearch" || config?.db_type === "meilisearch" || config?.db_type === "solr" || config?.db_type === "couchdb") {
        await loadElasticsearchIndices(node.connectionId);
      } else if (config?.db_type === "milvus") {
        await loadMilvusDatabases(node.connectionId);
      } else if (config?.db_type === "qdrant" || config?.db_type === "weaviate" || config?.db_type === "chromadb") {
        await loadVectorCollections(node.connectionId);
      } else if (config?.db_type === "mq") {
        await loadMqTenants(node.connectionId, options);
      } else if (config?.db_type === "mqtt") {
        await loadMqttTopics(node.connectionId);
      } else if (config?.db_type === "nacos") {
        await loadNacosNamespaces(node.connectionId, options);
      } else {
        await loadDatabases(node.connectionId, options);
      }
    } else if (node.type === "native-job-group") {
      await loadNativeJobGroup(node, options);
    } else if (node.type === "native-job-scheduler") {
      if (options?.force) await Promise.all((node.children ?? []).map((child) => loadNativeJobGroup(child, options)));
      node.isExpanded = true;
    } else if (node.type === "oracle-shared-objects" || node.type === "connection-extensions") {
      node.isExpanded = true;
    } else if (node.type === "oracle-db-links") {
      await loadOracleDatabaseLinks(node, options);
    } else if (node.type === "mongo-db" && node.connectionId && node.database) {
      await loadMongoCollections(node.connectionId, node.database);
    } else if (node.type === "vector-database" && node.connectionId && node.database) {
      await loadVectorCollections(node.connectionId, node.database);
    } else if (node.type === "mongo-collection" && node.connectionId && node.database) {
      await loadTableGroups(node.connectionId, node.database, node.label, node.schema, node.id);
    } else if (node.type === "mongo-gridfs") {
      node.isExpanded = true;
    } else if (node.type === "doris-catalog" && node.connectionId) {
      await loadDorisCatalogDatabases(node, options);
    } else if (node.type === "group-tablespaces" && node.connectionId) {
      await loadXuguTablespaces(node, options);
    } else if (node.type === "database" && node.connectionId && hasTreeNodeDatabaseContext(node)) {
      if (node.catalog && node.catalog !== "internal") {
        await loadDorisCatalogTables(node, options);
      } else {
        const config = getConfig(node.connectionId);
        const effectiveDbType = effectiveDatabaseTypeForConnection(config);
        if (config?.db_type === "sqlserver") {
          await loadSqlServerDatabaseObjects(node.connectionId, node.database, options);
        } else if ((usesTreeSchemaMode(effectiveDbType) && !connectionUsesDatabaseObjectTreeMode(config)) || connectionShouldDiscoverJdbcSchemas(config)) {
          await loadSchemas(node.connectionId, node.database, options);
        } else {
          await loadTables(node.connectionId, node.database, undefined, options);
        }
      }
    } else if (node.type === "schema" && node.connectionId && hasTreeNodeDatabaseContext(node) && schemaNodeHasLoadableName(effectiveDatabaseTypeForConnection(getConfig(node.connectionId)), node.schema)) {
      await loadTables(node.connectionId, node.database, node.schema, options);
    } else if (node.type === "linked-server-root" && node.connectionId) {
      await loadSqlServerLinkedServers(node.connectionId, options);
    } else if (node.type === "linked-server" && node.connectionId) {
      await loadSqlServerLinkedServerCatalogs(node, options);
    } else if (node.type === "linked-server-catalog" && node.connectionId) {
      await loadSqlServerLinkedServerSchemas(node, options);
    } else if (node.type === "linked-server-schema" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.schema) {
      await loadTables(node.connectionId, node.database, node.schema, options);
    } else if ((node.type === "table" || node.type === "view" || node.type === "materialized_view") && node.connectionId && hasTreeNodeDatabaseContext(node)) {
      await loadTableGroups(node.connectionId, node.database, node.label, node.schema, node.id, node.catalog);
    } else if (node.type === "type" && isXuguTypeMemberContainer(node, getConfig(node.connectionId || "")?.db_type)) {
      // Xugu object types expose attributes and methods through the scoped
      // completion endpoint. Do not route them through the generic custom-type
      // loader, which treats the type name as a table and issues getColumns.
      await loadXuguTypeMembers(node, options);
    } else if (node.type === "type") {
      await loadCustomTypeChildren(node, options);
    } else if (node.type === "group-columns" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.tableName) {
      await loadColumns(node.connectionId, node.database, node.tableName, node.schema, node.id, node.catalog);
    } else if (node.type === "group-indexes" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.tableName) {
      await loadIndexes(node.connectionId, node.database, node.tableName, node.schema, node.id, node.catalog);
    } else if (node.type === "group-fkeys" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.tableName) {
      await loadForeignKeys(node.connectionId, node.database, node.tableName, node.schema, node.id, node.catalog);
    } else if (node.type === "group-triggers" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.tableName) {
      await loadTriggers(node.connectionId, node.database, node.tableName, node.schema, node.id, node.catalog);
    } else if (node.type === "group-constraints" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.tableName) {
      await loadConstraints(node.connectionId, node.database, node.tableName, node.schema, node.id, node.catalog);
    } else if (node.type === "group-table-partitions" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.tableName) {
      await loadPartitions(node.connectionId, node.database, node.tableName, node.schema, node.id, node.catalog);
    } else if (node.type === "group-table-subpartitions" && node.connectionId && hasTreeNodeDatabaseContext(node) && node.tableName) {
      await loadSubpartitions(node.connectionId, node.database, node.tableName, node.schema, node.id, node.catalog);
    } else if (objectTypesForGroupNode(node.type)) {
      await loadObjectGroupChildren(node, options);
    } else if (node.type === "group-partitions") {
      if (isLazyChildTableGroup(node) && !node.children?.length) await loadTableChildTables(node.id);
      node.isExpanded = true;
    } else if ((node.type === "group-extensions" || node.type === "group-event-triggers") && node.connectionId && hasTreeNodeDatabaseContext(node)) {
      const connectionId = node.connectionId;
      await ensureConnected(connectionId);
      const generation = metadataGenerationFor(connectionId);
      const loadOptions = { ...options, connectedOnly: true, isCurrent: () => connectedIds.value.has(connectionId) && generation === metadataGenerationFor(connectionId) };
      const load = () => (node.type === "group-extensions" ? loadExtensions(connectionId, node.database || "", loadOptions) : loadEventTriggers(connectionId, node.database || "", loadOptions));
      if (options?.force) await load();
      else await relationalNavigationQueue.enqueue(JSON.stringify([connectionId, generation, node.id, node.catalog, node.linkedServer, node.linkedCatalog, node.linkedSchema, 0, ""]), load, true);
      const current = findNode(treeNodes.value, node.id);
      if (current && connectedIds.value.has(connectionId) && generation === metadataGenerationFor(connectionId) && isTreeNodeChildrenLoaded(current.id)) current.isExpanded = true;
    }
  }

  async function restoreExpandedChildren(node: TreeNode, expandedIds: Set<string>, options?: LoadTreeOptions, isCurrent: () => boolean = () => true) {
    if (!isCurrent()) return;
    if (!node.children) return;
    for (const child of node.children) {
      if (!isCurrent()) return;
      if (!expandedIds.has(child.id)) continue;
      await loadTreeNodeChildren(child, options);
      if (!isCurrent()) return;
      await restoreExpandedChildren(child, expandedIds, options, isCurrent);
    }
  }

  function tableCommentListParent(target: TreeNode): TreeNode | null {
    const visited = new WeakSet<TreeNode>();
    const visit = (nodes: TreeNode[], listParent: TreeNode | null): TreeNode | null => {
      for (const current of nodes) {
        if (current === target) return listParent;
        if (visited.has(current)) continue;
        visited.add(current);
        const parent = sidebarTableSearchTreeCacheKey(current) ? current : listParent;
        const found = visit(current.children ?? [], parent) ?? visit(current.hiddenChildren ?? [], parent);
        if (found) return found;
      }
      return null;
    };
    const parent = visit(treeNodes.value, null);
    if (parent) return parent;

    // An indexed search hit may not be among the loaded pages. Reuse the index
    // builder's identity rules rather than guessing its parent from a colon ID.
    // Visible index results have already registered their scope in memory.
    const scopes = [...(sidebarTableSearchIndexManifest ?? []), ...sidebarTableSearchBuildingScopes.values()];
    for (const scope of scopes) {
      if (scope.connectionId !== target.connectionId || scope.database !== target.database || scope.catalog !== target.catalog) continue;
      if (scope.schema !== undefined && scope.schema !== target.schema) continue;
      const entries: TableInfo[] = [{ name: target.label, table_type: target.type.toUpperCase(), schema: target.schema }];
      if (!findSidebarActionTarget(buildSidebarIndexedTableNodes({ ...scope, entries }), target)) continue;
      return findSidebarTreeNodeByIdentity(scope.parentNodeId, scope) ?? { id: scope.parentNodeId, type: scope.nodeType as TreeNode["type"], label: "", connectionId: scope.connectionId, database: scope.database, schema: scope.schema, catalog: scope.catalog };
    }
    return null;
  }

  function tableCommentTreeCacheKey(parent: TreeNode): string | null {
    if (!parent.connectionId || !hasTreeNodeDatabaseContext(parent)) return null;
    if (sidebarIndexedObjectGroupTypes.has(parent.type)) return objectGroupCacheKey(parent);
    const config = getConfig(parent.connectionId);
    if (parent.type === "database" && parent.catalog && connectionIsDorisFamilyCatalogCapable(config)) return schemaCacheKey(parent.connectionId, `doris-catalog:${parent.catalog}`, parent.database, "objects-simple-v6");
    if (parent.type !== "database" && parent.type !== "schema") return null;
    const simple = useSettingsStore().editorSettings.sidebarObjectDisplay === "simple";
    const baseVersion = objectTreeCacheVersion(config, parent.database, parent.schema, simple ? "objects-simple-v9" : "objects-grouped-v9");
    const profileKey = driverProfileObjectTreeProfileForConnection(config)?.cacheKey;
    return schemaCacheKey(parent.connectionId, parent.database, parent.schema || "", !simple && profileKey ? `${baseVersion}:${profileKey}` : baseVersion);
  }

  async function updateSidebarTableSearchComment(target: TreeNode, comment: string | null, parent: TreeNode | null, isCurrent: () => boolean) {
    const manifest = await loadSidebarTableSearchIndexManifest();
    if (!isCurrent() || !target.connectionId || !hasTreeNodeDatabaseContext(target)) return;
    const update: SidebarTableCommentUpdate = { revision: (sidebarTableCommentUpdate.value?.revision ?? 0) + 1, connectionId: target.connectionId, database: target.database, schema: target.schema, catalog: target.catalog, tableName: target.label, comment };
    const parentScope = parent && sidebarTableSearchIndexScopeForNode(parent);
    const scopes = [...new Map([...manifest, ...sidebarTableSearchBuildingScopes.values(), ...(parentScope ? [parentScope] : [])].map((scope) => [scope.cacheKey, scope])).values()].filter(
      (scope) => scope.connectionId === update.connectionId && scope.database === update.database && scope.catalog === update.catalog && (scope.schema === undefined || scope.schema === update.schema),
    );
    sidebarTableCommentUpdates.record(update);
    const writes = scopes.map((scope) => {
      const cached = sidebarTableSearchIndexCache.get(scope.cacheKey);
      if (cached?.entries) setSidebarTableSearchIndexMemoryCache(scope.cacheKey, { ...cached, entries: patchSidebarTableComments(scope, cached.entries, [update]) });
      const connectionGeneration = sidebarTableSearchIndexConnectionGeneration(scope.connectionId);
      const scopeGeneration = sidebarTableSearchIndexScopeGeneration(scope.cacheKey);
      const canWrite = () => isCurrent() && sidebarTableSearchIndexGenerationIsCurrent(scope.connectionId, scope.cacheKey, connectionGeneration, scopeGeneration);
      // Read inside the queue: simultaneous refreshes of different tables in
      // one index must preserve each other's rows, as well as any newer build.
      return serializeSidebarTableSearchIndexPersistence(scope.cacheKey, async () => {
        if (!canWrite()) return;
        const payload = await api.loadSchemaCache<Record<string, unknown>>(scope.cacheKey).catch(() => null);
        const index = decodeSchemaTreeCache(payload)?.tableSearchIndex;
        if (!payload || !index || !canWrite()) return;
        const nextIndex = patchSidebarTableCommentIndex(scope, index, [update]);
        if (nextIndex !== index) await api.saveSchemaCache(scope.cacheKey, { ...payload, tableSearchIndex: nextIndex }).catch(() => undefined);
      });
    });
    // Updating a row is not a scope invalidation: keep complete indexes and
    // expanded search details, including results in unrelated scopes.
    sidebarTableCommentUpdate.value = update;
    await Promise.all(writes);
  }

  async function refreshTableNodeComment(node: TreeNode, isCurrent: () => boolean) {
    if (node.type !== "table" || !node.connectionId || !hasTreeNodeDatabaseContext(node) || parseSqlServerLinkedSchema(node.schema)) return;
    const config = getConfig(node.connectionId);
    if (!getTableStructureCapabilities(effectiveDatabaseTypeForConnection(config), config?.db_type, config?.database_info?.productVersion).comment) return;
    const identity = createSidebarActionTarget(node);
    const findTarget = () => findSidebarActionTarget(treeNodes.value, identity) ?? findSidebarSearchDetailNode(identity);
    const target = findTarget();
    if (!target || !isCurrent()) return;
    const searchDetail = findSidebarSearchDetailNode(identity);
    let comment: string | null;
    try {
      comment = await api.getTableComment(node.connectionId, node.database, metadataQuerySchema(node.connectionId, node.database, node.schema), node.label, node.catalog);
    } catch {
      // Optional metadata may be unsupported or denied. Keep the old comment
      // without preventing the table's columns/indexes from refreshing.
      return;
    }
    // A parent reload can replace a same-id node while this request is pending.
    // Do not let that old response overwrite the replacement's metadata.
    const canUpdate = () => isCurrent() && connectedIds.value.has(node.connectionId!) && findTarget() === target;
    if (!canUpdate()) return;
    target.comment = comment;
    // A search result expanded before its page arrived can still be on screen.
    if (searchDetail && searchDetail !== target && findSidebarSearchDetailNode(identity) === searchDetail) searchDetail.comment = comment;

    // The comment belongs to the containing list's cached row, not the table's
    // child groups. Invalidate that list without resetting its pages or caret.
    const parent = tableCommentListParent(target);
    const cacheKey = parent && tableCommentTreeCacheKey(parent);
    if (parent && cacheKey) {
      const scope = { connectionId: node.connectionId, database: node.database, schema: metadataQuerySchema(node.connectionId, node.database, parent.schema) };
      metadataListPageCache.invalidate({ ...scope, kind: "table-list-page" });
      metadataListPageCache.invalidate({ ...scope, kind: "object-list-page" });
      const pending = (reusableTreeCacheWrites.get(cacheKey) ?? Promise.resolve())
        .catch(() => undefined)
        .then(async () => {
          if (!canUpdate()) return;
          reusableTreeCacheSavedRevisions.set(cacheKey, -1);
          // Null is a miss for the tree decoder. Write only this exact key:
          // deleting its prefix would also remove the complete search index.
          await api.saveSchemaCache(cacheKey, null).catch(() => undefined);
        });
      reusableTreeCacheWrites.set(cacheKey, pending);
      try {
        await pending;
      } finally {
        if (reusableTreeCacheWrites.get(cacheKey) === pending) reusableTreeCacheWrites.delete(cacheKey);
      }
    }
    await updateSidebarTableSearchComment(target, comment, parent, canUpdate);
  }

  /** Database, schema, catalog and table-like nodes keep their caret state as the user left it on refresh (#14919, #15079). */
  const shouldPreserveCollapsedState = (node: TreeNode) =>
    node.type === "database" || node.type === "schema" || node.type === "mongo-db" || node.type === "vector-database" || node.type === "doris-catalog" || node.type === "table" || node.type === "view" || node.type === "materialized_view" || node.type === "mongo-collection";

  async function refreshTreeNode(node: TreeNode, options?: { skipObjectCacheInvalidation?: boolean; sidebarSearch?: boolean; visibilityOnly?: boolean }): Promise<void> {
    if (options?.sidebarSearch) {
      return withSidebarSearchLoad(node.connectionId, () => refreshTreeNode(node, { ...options, sidebarSearch: false }));
    }
    const exactTrigger = exactOracleTriggerNodeMetadata(node);
    if (exactTrigger && node.connectionId && node.database) {
      const parent = findParentNode(treeNodes.value, node.id);
      if (parent) {
        if (!options?.skipObjectCacheInvalidation) await invalidateOracleTriggerLists({ connectionId: node.connectionId, database: node.database, catalog: node.catalog, owner: exactTrigger.owner }, exactTrigger.parent ? [exactTrigger.parent] : []);
        if (parent.type === "group-triggers" && parent.tableName) await loadTriggers(parent.connectionId!, parent.database!, parent.tableName, parent.schema, parent.id, parent.catalog);
        else await loadTreeNodeChildren(parent, { force: true });
        return;
      }
    }
    if (!options?.visibilityOnly) {
      invalidateCompletionCachesForNode(node);
      invalidateMetadataCachesForNode(node, options);
    }
    if (node.type === "trigger") {
      const parentNode = findParentNode(treeNodes.value, node.id) ?? (node.id.lastIndexOf(":") > 0 ? findNode(treeNodes.value, node.id.slice(0, node.id.lastIndexOf(":"))) : null);
      if (parentNode) {
        await refreshTreeNode(parentNode, options);
        return;
      }
    }
    // !node.tableName is generic: table-level structure groups (columns/indexes/fkeys/constraints/partitions/table triggers)
    // stay off the schema-level object-group loader, not just triggers.
    if (objectTypesForGroupNode(node.type) && !node.tableName) {
      clearLoadedChildrenCache(node.id, { deletePersisted: false });
      if (usesNativeRelationalDirectory(getConfig(node.connectionId ?? "")) && !node.linkedServer && !activeTreeLoadSearchFilter(options)) {
        await loadRelationalNavigationGroup({ ...node, relationalNavigationSources: [node.id] }, true);
      } else {
        await loadObjectGroupChildren(node, { force: true });
      }
      await invalidateSidebarTableSearchIndexesForTreeRefresh(node);
      return;
    }

    const parentId = objectGroupRefreshParentId(node);
    const parentNode = parentId ? findNode(treeNodes.value, parentId) : null;
    if (parentNode) {
      await refreshTreeNode(parentNode, options);
      return;
    }

    if (node.connectionId && !connectedIds.value.has(node.connectionId)) return;
    if (node.type === "table") {
      // The child loaders prefer the live table once its page arrives. Refresh
      // that same instance so an expanded search detail keeps its children.
      const live = findSidebarActionTarget(treeNodes.value, node);
      if (live) {
        node = live;
      } else {
        retainSidebarSearchDetailTable(node);
        node = resolveSidebarSearchDetailTable(node);
      }
    }
    const expandedIds = collectExpandedNodeIds([node]);
    expandedIds.add(node.id);
    const previousChildren = node.children;
    const previousHiddenChildren = node.hiddenChildren;
    const previousObjectCount = node.objectCount;
    const previousExpanded = Boolean(treeNodeInSidebarTree(node)?.isExpanded ?? node.isExpanded);
    const previousLoadedIds = [...loadedTreeNodeChildrenIds.value].filter((id) => id === node.id || id.startsWith(`${node.id}:`));
    const previousConfirmedEmptyIds = [...confirmedEmptyTreeNodeIds.value].filter((id) => id === node.id || id.startsWith(`${node.id}:`));
    const connectionRevision = node.connectionId ? connectionStateRevision(node.connectionId) : undefined;
    const refreshGeneration = ++nextTreeRefreshGeneration;
    activeTreeRefreshGenerations.set(node.id, refreshGeneration);
    const ownsRefreshGeneration = () => activeTreeRefreshGenerations.get(node.id) === refreshGeneration;
    const isCurrentRefresh = () => ownsRefreshGeneration() && (!node.connectionId || connectionStateRevision(node.connectionId) === connectionRevision);
    try {
      await clearPersistedTreeCacheForNode(node);
      if (!isCurrentRefresh()) return;
      clearLoadedChildrenCache(node.id, { skipMetadataInvalidation: options?.visibilityOnly });
      if (node.type !== "connection-group") {
        node.children = [];
      }
      const reloadOptions = { force: true, visibilityOnly: options?.visibilityOnly };
      await loadTreeNodeChildren(node, reloadOptions);
      if (isCurrentRefresh()) {
        await restoreExpandedChildren(node, expandedIds, reloadOptions, isCurrentRefresh);
        if (isCurrentRefresh()) {
          // Database, schema, and table nodes keep their caret state as the user left
          // it; refreshing a collapsed node must not pop it open (#14919, #15079).
          // Other node types (e.g. connections, custom types) keep the load-marks-expanded behaviour.
          if (!previousExpanded && shouldPreserveCollapsedState(node)) {
            node.isExpanded = false;
            const target = treeNodeInSidebarTree(node);
            if (target && target !== node) target.isExpanded = false;
          }
          await refreshTableNodeComment(node, isCurrentRefresh);
          if (isCurrentRefresh()) await invalidateSidebarTableSearchIndexesForTreeRefresh(node);
        }
      }
    } catch (error) {
      // A stale failure must never overwrite a newer successful (including empty) result.
      if (isCurrentRefresh()) {
        const target = treeNodeInSidebarTree(node);
        if (target) {
          target.children = previousChildren;
          target.hiddenChildren = previousHiddenChildren;
          target.objectCount = previousObjectCount;
          target.isExpanded = previousExpanded;
          clearLoadedChildrenCache(target.id, { deletePersisted: false });
          for (const id of previousLoadedIds) loadedTreeNodeChildrenIds.value.add(id);
          for (const id of previousConfirmedEmptyIds) confirmedEmptyTreeNodeIds.value.add(id);
        }
      }
      throw error;
    } finally {
      if (ownsRefreshGeneration()) {
        activeTreeRefreshGenerations.delete(node.id);
      }
    }
  }

  /**
   * Connection-node refresh: fully invalidate the connection's object caches
   * (DDL + object metadata, memory and persisted) and surface deletion
   * failures before the tree reload runs. Tree-reload failures propagate
   * unmarked and keep the original connect-failure handling.
   */
  async function refreshConnectionTreeNode(node: TreeNode): Promise<void> {
    if (node.type !== "connection" || !node.connectionId) return refreshTreeNode(node);
    await invalidateObjectDdlCache({ connectionId: node.connectionId }, { strict: true });
    await refreshTreeNode(node, { skipObjectCacheInvalidation: true });
  }

  async function refreshTreeNodeForTableNameFilter(node: TreeNode, scopeKey: string, revision: number) {
    invalidateMetadataCachesForNode(node);
    // 侧栏搜索索引的生命周期独立于元数据缓存：过滤器变更后若不失效旧索引，
    // 顶部搜索会继续用未过滤的索引把过滤掉的表重新列出来。
    const searchIndexScope = sidebarTableSearchIndexScopeForNode(node);
    if (searchIndexScope) {
      await invalidateSidebarTableSearchIndexScopes([searchIndexScope], (scope) => scope.parentNodeId === node.id);
    }
    // !node.tableName is generic: table-level structure groups (columns/indexes/fkeys/constraints/partitions/table triggers)
    // stay off the schema-level object-group loader, not just triggers.
    if (objectTypesForGroupNode(node.type) && !node.tableName) {
      clearLoadedChildrenCache(node.id);
      await loadObjectGroupChildren(node, {
        force: true,
        tableNameFilterScopeKey: scopeKey,
        expectedTableNameFilterRevision: revision,
      });
      return;
    }
    await refreshTreeNode(node);
  }

  async function refreshDatabaseTreeNode(connectionId: string, database: string, catalog?: string) {
    // Refreshing a database means its schema set may have changed outside the app
    // (CREATE SCHEMA in another client, or the app's own create/drop). Drop the
    // schema picker and completion lists too, or the editor keeps offering the set
    // it cached on mount (#14582). invalidateCompletionCache drops the schema
    // picker cache with them, so one call covers both.
    invalidateCompletionCache(connectionId, database);
    const node = findDatabaseTreeNode(treeNodes.value, connectionId, database, catalog);
    if (node) {
      await refreshTreeNode(node);
      return;
    }
    if (catalog) {
      const catalogNode = findNode(treeNodes.value, dorisCatalogId(connectionId, catalog));
      if (catalogNode) {
        await refreshTreeNode(catalogNode);
        return;
      }
    }
    await loadDatabases(connectionId, { force: true });
  }

  async function refreshObjectListTreeNode(connectionId: string, database: string, schema?: string, catalog?: string, schemaOnly = false) {
    const match = { connectionId, database, schema };
    invalidateMetadataCaches(match);
    void invalidateObjectDdlCache(match);
    const shouldRefreshSchemaNode = !!schema && !catalog;
    const node = shouldRefreshSchemaNode ? findNode(treeNodes.value, `${connectionId}:${database}:${schema}`) : null;
    if (node) {
      await refreshTreeNode(node);
    } else if (!schemaOnly) {
      await refreshDatabaseTreeNode(connectionId, database, catalog);
    }
    void loadSidebarTableStorage({ connectionId, database, schema: schema || "" }, { force: true });
  }

  // Saving structure does not replace existing sidebar column nodes. Reload only
  // materialized groups so their labels and DDL metadata stay current, including
  // groups the user has since collapsed, without opening new branches.
  async function refreshTableColumnsTree(connectionId: string, database: string, table: string, schema?: string, catalog?: string) {
    if (!connectedIds.value.has(connectionId)) return;
    const querySchema = metadataQuerySchema(connectionId, database, schema);
    const groups = findTreeNodes(
      treeNodes.value,
      (node) =>
        node.type === "group-columns" &&
        node.connectionId === connectionId &&
        node.database === database &&
        node.tableName === table &&
        metadataQuerySchema(connectionId, database, node.schema) === querySchema &&
        (node.catalog || "") === (catalog || "") &&
        !!(node.isExpanded || node.isLoading || node.children?.length || isTreeNodeChildrenLoaded(node.id)),
    );
    await Promise.all(groups.map((node) => loadColumns(connectionId, database, table, node.schema, node.id, node.catalog, { preserveExpansion: true })));
  }

  function isSchemaAwareDatabase(connectionId: string): boolean {
    return isSchemaAware(getConfig(connectionId)?.db_type);
  }

  function isPostgresLikeForExtensions(dbType?: string): boolean {
    return dbType === "postgres" || dbType === "gaussdb" || dbType === "kwdb" || dbType === "opengauss" || dbType === "highgo" || dbType === "uxdb" || dbType === "vastbase" || dbType === "kingbase";
  }

  function metadataQuerySchema(connectionId: string, database: string, schema?: string): string {
    return connectionObjectTreeQuerySchema(getConfig(connectionId), database, schema);
  }

  const COMPLETION_CACHE_MAX = 50;

  function evictOldestCacheEntries(cache: Record<string, unknown>, max: number) {
    const keys = Object.keys(cache);
    if (keys.length <= max) return;
    const toRemove = keys.slice(0, keys.length - max);
    for (const key of toRemove) {
      delete cache[key];
    }
  }

  function completionScopeKey(connectionId: string, database: string, schema?: string): string {
    return `${connectionId}:${database}:${schema?.toLowerCase() ?? ""}`;
  }

  function completionTableScopeKey(connectionId: string, database: string, schema?: string, catalog?: string): string {
    return `${connectionId}:${database}:${catalog?.toLowerCase() ?? ""}:${schema?.toLowerCase() ?? ""}`;
  }

  function completionColumnsKey(connectionId: string, database: string, table: string, schema?: string, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): string {
    const config = getConfig(connectionId);
    const databaseType = config?.db_type;
    if (databaseType === "dameng" || (databaseType === "jdbc" && effectiveDatabaseTypeForConnection(config) === "dameng")) {
      const identifiers = damengCompletionColumnIdentifiers(config, table, schema, context);
      return `${connectionId}:${database}:${catalog ?? ""}:${identifiers.schema ?? ""}:${identifiers.table}`;
    }
    const effectiveDbType = effectiveDatabaseTypeForConnection(config);
    if (effectiveDbType === "oracle" || effectiveDbType === "oceanbase-oracle") {
      const normalizedTable = context?.tableQuoted === false ? table.toUpperCase() : table;
      const normalizedSchema = schema && context?.schemaQuoted === false ? schema.toUpperCase() : (schema ?? "");
      return `${connectionId}:${database}:${catalog ?? ""}:${normalizedSchema}:${normalizedTable}`;
    }
    const baseKey = `${completionTableScopeKey(connectionId, database, schema, catalog)}:${table.toLowerCase()}`;
    if (databaseType !== "postgres" || (!context?.tableQuoted && !context?.schemaQuoted)) return baseKey;
    const quotedSchema = context.schemaQuoted ? encodeURIComponent(schema ?? "") : "";
    const quotedTable = context.tableQuoted ? encodeURIComponent(table) : "";
    return `${baseKey}:quoted:s=${quotedSchema}:t=${quotedTable}`;
  }

  function completionColumnPrefixKey(connectionId: string, database: string, table: string, schema: string | undefined, prefix: string, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): string {
    return `${completionColumnsKey(connectionId, database, table, schema, catalog, context)}:prefix:${prefix.trim().toLowerCase()}`;
  }

  function completionForeignKeysKey(connectionId: string, database: string, table: string, schema?: string, catalog?: string): string {
    return `${connectionId}:${database}:${catalog ?? ""}:${schema ?? ""}:${table}:fkeys`;
  }

  function completionTableCacheKeyMatches(key: string, connectionId: string, database: string, tableName: string, schema?: string, catalog?: string): boolean {
    const normalizedKey = key.toLowerCase();
    const prefix = `${connectionId}:${database}:`.toLowerCase();
    if (!normalizedKey.startsWith(prefix)) return false;
    const tableToken = `:${tableName.toLowerCase()}`;
    const tableOffset = normalizedKey.lastIndexOf(tableToken);
    if (tableOffset < prefix.length - 1) return false;
    const trailing = normalizedKey.slice(tableOffset + tableToken.length);
    if (trailing && !trailing.startsWith(":")) return false;
    const normalizedSchema = schema?.trim().toLowerCase();
    const normalizedCatalog = catalog?.trim().toLowerCase();
    const scope = normalizedKey.slice(prefix.length, tableOffset);
    if (normalizedCatalog) {
      const catalogScope = `${normalizedCatalog}:${normalizedSchema ?? ""}`;
      return scope === catalogScope || (!!normalizedSchema && scope === normalizedSchema);
    }
    if (!normalizedSchema) return true;
    return scope === normalizedSchema || scope.endsWith(`:${normalizedSchema}`);
  }

  function invalidateCompletionTableCache(connectionId: string, database: string, tableName: string, schema?: string, catalog?: string): number {
    bumpCompletionCacheRevision(connectionId, database);
    const matches = (key: string) => completionTableCacheKeyMatches(key, connectionId, database, tableName, schema, catalog);
    let removed = 0;
    for (const cache of [completionColumnsCache.value, completionForeignKeysCache.value, mongoCompletionFieldsCache.value, mongoCompletionIndexesCache.value]) {
      for (const key of Object.keys(cache)) {
        if (!matches(key)) continue;
        delete cache[key];
        removed++;
      }
    }
    for (const cache of [completionColumnIndex, completionForeignKeyIndex, completionInFlight]) {
      for (const key of cache.keys()) {
        if (!matches(key)) continue;
        cache.delete(key);
        removed++;
      }
    }
    for (const key of completionColumnPrefixIndex.keys()) {
      const prefixMarker = key.toLowerCase().lastIndexOf(":prefix:");
      const baseKey = prefixMarker >= 0 ? key.slice(0, prefixMarker) : key;
      if (!matches(baseKey)) continue;
      completionColumnPrefixIndex.delete(key);
      removed++;
    }
    return removed;
  }

  function invalidateCompletionCachesForNode(node: TreeNode) {
    if (!node.connectionId) return;
    if (typeof node.database !== "string") {
      invalidateCompletionCache(node.connectionId);
      return;
    }
    if (node.tableName) {
      invalidateCompletionTableCache(node.connectionId, node.database, node.tableName, node.schema, node.catalog);
      return;
    }
    invalidateCompletionCache(node.connectionId, node.database);
  }

  function touchCompletionIndex<T>(index: Map<string, { touched: number } & T>, key: string, value: T, max = COMPLETION_CACHE_MAX) {
    index.set(key, { ...value, touched: Date.now() });
    if (index.size <= max) return;
    const oldest = [...index.entries()].sort(([, a], [, b]) => a.touched - b.touched).slice(0, index.size - max);
    for (const [oldKey] of oldest) index.delete(oldKey);
  }

  function completionLimiterScope(connectionId: string, database = ""): string {
    return `${connectionId}:${database}`;
  }

  function withCompletionInFlight<T>(key: string, load: (track: TrackCompletionRequest) => Promise<T>, limit?: { scope: string; kind: string }, onRemote?: CompletionRemoteObserver): Promise<T> {
    const existing = completionInFlight.get(key);
    if (existing) {
      if (onRemote && !existing.observers.has(onRemote)) {
        existing.observers.add(onRemote);
        for (const request of existing.requests) onRemote(request);
      }
      return existing.promise as Promise<T>;
    }
    const requests = new Set<Promise<unknown>>();
    const observers = new Set(onRemote ? [onRemote] : []);
    const track: TrackCompletionRequest = (request) => {
      if (requests.has(request)) return request;
      requests.add(request);
      for (const observer of observers) observer(request);
      const settled = () => requests.delete(request);
      void request.then(settled, settled);
      return request;
    };
    const start = () => load(track);
    const run = () => (limit ? completionMetadataLimiter.run(limit.scope, limit.kind, start) : start());
    // A busy metadata pool is transient: retry the read instead of returning an
    // empty candidate list, which would leave completion dead until the next
    // keystroke (#14075). Non-busy failures still surface on the first attempt.
    const promise = (
      limit
        ? retryCompletionMetadata(run, {
            kind: limit.kind,
            onRetry: (event) => console.debug("[DBX][completion-metadata:retry]", { ...event, scope: limit.scope }),
          })
        : run()
    ).finally(() => {
      if (completionInFlight.get(key)?.promise === promise) completionInFlight.delete(key);
    });
    completionInFlight.set(key, { promise, requests, observers });
    return promise;
  }

  function completionAssistantRequestKey(request: CompletionAssistantRequest): string {
    return JSON.stringify({
      connection_id: request.connection_id,
      database: request.database,
      schema: request.schema ?? "",
      object_kinds: [...(request.object_kinds ?? [])].sort(),
      mask: request.mask ?? "",
      case_sensitive: !!request.case_sensitive,
      global_search: !!request.global_search,
      max_results: request.max_results ?? null,
      search_in_comments: !!request.search_in_comments,
      search_in_definitions: !!request.search_in_definitions,
      parent_schema: request.parent_schema ?? "",
      parent_name: request.parent_name ?? "",
      parent_type: request.parent_type ?? "",
      match_mode: request.match_mode ?? "prefix",
    });
  }

  async function completionAssistantSearch(request: CompletionAssistantRequest, requestRevision = completionCacheRevision(request.connection_id, request.database), options: CompletionRequestOptions = {}): Promise<CompletionAssistantResponse> {
    return withCompletionInFlight(
      `${request.connection_id}:${request.database}:assistant:${requestRevision}:${completionAssistantRequestKey(request)}`,
      async (track) => {
        if (options.allowConnection === false || options.activateConnection === false) {
          if (!connectedIds.value.has(request.connection_id)) return { candidates: [], incomplete: true, fallback_used: false };
        } else {
          await ensureConnected(request.connection_id);
        }
        return track(api.completionAssistantSearch(request));
      },
      undefined,
      options.onRemote,
    );
  }

  async function loadPackageMembers(node: TreeNode, options?: LoadTreeOptions): Promise<void> {
    if (node.type !== "package" || !node.connectionId || !node.database) return;
    const databaseType = effectiveDatabaseTypeForConnection(getConfig(node.connectionId));
    if (!supportsPackageMemberExpansion(databaseType, databaseCompatibilityMode(node.connectionId, node.database))) return;
    const connectionId = node.connectionId;
    const database = node.database;
    const schema = node.schema;
    const packageName = node.objectName || node.label;
    let load = beginTreeNodeLoad(node);

    try {
      await runTreeMetadataLoad(
        {
          kind: "package-members",
          connectionId,
          database,
          schema,
          nodeKind: node.type,
          extra: { packageName },
        },
        async () => {
          await ensureConnected(connectionId);
          load = reclaimTreeNodeLoad(load, node);
          const response = await completionAssistantSearch({
            connection_id: connectionId,
            database,
            schema: schema ?? null,
            object_kinds: ["routine"],
            mask: "",
            case_sensitive: true,
            global_search: false,
            max_results: 1000,
            search_in_comments: false,
            search_in_definitions: false,
            parent_schema: schema ?? null,
            parent_name: packageName,
            ...(databaseType === "xugu" ? { parent_type: "package" as const } : {}),
            match_mode: "prefix",
          });
          const targetNode = treeNodeLoadTarget(load);
          if (!targetNode) return;
          if (databaseType === "oceanbase-oracle" && response.fallback_used) throw new Error("OceanBase agent does not support package member completion; update the agent");
          if (databaseType === "oceanbase-oracle" && response.incomplete) throw new Error("Package has more than 1000 members; use a member prefix in SQL completion to narrow the results");
          setChildren(targetNode, buildPackageMemberNodes(targetNode, response.candidates, databaseType));
          targetNode.isExpanded = true;
        },
        options,
      );
    } catch (error) {
      recordMetadataLoadError(connectionId, error, load);
      throw error;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  async function loadXuguTypeMembers(node: TreeNode, options?: Pick<LoadTreeOptions, "force" | "preserveCollapsedChildren">): Promise<void> {
    if (!isXuguTypeMemberContainer(node, getConfig(node.connectionId || "")?.db_type)) return;
    const connectionId = node.connectionId;
    const database = node.database;
    if (!connectionId || !database) return;
    if (node.isExpanded && !options?.force) {
      node.isExpanded = false;
      collapseSubtreeDescendants(node);
      if (!sidebarSearchQuery.value && !options?.preserveCollapsedChildren) releaseCollapsedTreeNodeChildren(node.id);
      return;
    }
    if (!options?.force && node.children && node.children.length > 0) {
      node.isExpanded = true;
      return;
    }

    const schema = node.schema || "";
    const parentName = node.objectName || node.label;
    let load = beginTreeNodeLoad(node);
    try {
      await runTreeMetadataLoad(
        {
          kind: "xugu-type-members",
          connectionId,
          database,
          schema,
          nodeKind: node.type,
          extra: { typeName: parentName },
        },
        async () => {
          await ensureConnected(connectionId);
          load = reclaimTreeNodeLoad(load, node);
          const [attributes, methods] = await Promise.all([
            completionAssistantSearch({
              connection_id: connectionId,
              database,
              schema,
              object_kinds: ["column"],
              mask: "",
              max_results: 500,
              global_search: false,
              parent_schema: schema,
              parent_name: parentName,
              parent_type: "type",
              match_mode: "prefix",
            }),
            completionAssistantSearch({
              connection_id: connectionId,
              database,
              schema,
              object_kinds: ["routine"],
              mask: "",
              max_results: 500,
              global_search: false,
              parent_schema: schema,
              parent_name: parentName,
              parent_type: "type",
              match_mode: "prefix",
            }),
          ]);
          const targetNode = treeNodeLoadTarget(load);
          if (!targetNode) return;
          const children = buildXuguTypeMemberNodes(targetNode, [...attributes.candidates, ...methods.candidates], {
            attributes: "tree.attributes",
            methods: "tree.methods",
          });
          setChildren(targetNode, children);
          targetNode.isExpanded = children.length > 0;
          if (children.length === 0) targetNode.xuguTypeMembersExpandable = false;
        },
      );
    } catch (error) {
      recordMetadataLoadError(connectionId, error, load);
      throw error;
    } finally {
      finishTreeNodeLoad(load);
    }
  }

  const ORACLE_SYSTEM_COMPLETION_SCHEMAS = new Set(["SYS", "SYSTEM", "SYSMAN", "DBSNMP", "OUTLN", "XDB", "MDSYS", "CTXSYS", "WMSYS"]);
  const FILTERED_ROUTINE_COMPLETION_DATABASES = new Set<DatabaseType>(["mysql", "postgres", "sqlserver", "oracle", "oceanbase-oracle", "opengauss"]);

  function completionPreferredSchema(connectionId: string, preferredSchema?: string): string | undefined {
    return preferredSchema?.trim() || getConfig(connectionId)?.username?.trim() || undefined;
  }

  function completionCandidateSchemaBoost(schema: string | null | undefined, preferredSchema?: string): number {
    if (schema && preferredSchema && schema.toLowerCase() === preferredSchema.toLowerCase()) return 2400;
    if (schema?.toUpperCase() === "PUBLIC") return 1200;
    if (schema && ORACLE_SYSTEM_COMPLETION_SCHEMAS.has(schema.toUpperCase())) return -1200;
    return 0;
  }

  function completionCandidateApplyName(name: string, schema: string | null | undefined, preferredSchema?: string): string {
    if (!schema || schema.toUpperCase() === "PUBLIC" || (preferredSchema && schema.toLowerCase() === preferredSchema.toLowerCase())) return name;
    return `${schema}.${name}`;
  }

  function completionAssistantTables(candidates: CompletionAssistantCandidate[], preferredSchema?: string, withOracleMetadata = false): SqlCompletionTable[] {
    return candidates
      .filter((candidate) => candidate.kind === "table" || candidate.kind === "view" || candidate.kind === "materialized_view")
      .map((candidate) => {
        const comment = candidate.comment?.trim();
        const detail = completionTableDetail(comment);
        const table: SqlCompletionTable = {
          name: candidate.name,
          schema: candidate.schema ?? undefined,
          type: sqlObjectNavigationTypeFromTableType(candidate.data_type || candidate.kind),
          ...(detail ? { detail, comment } : {}),
          ...completionTableTypeMetadata(candidate.data_type),
        };
        if (candidate.target_name) {
          const targetType = candidate.target_type ? sqlObjectNavigationTypeFromTableType(candidate.target_type) : undefined;
          table.target = {
            name: candidate.target_name,
            schema: candidate.target_schema ?? undefined,
            ...(targetType ? { type: targetType } : {}),
          };
        }
        if (!withOracleMetadata) return table;
        const kind = (candidate.data_type || candidate.kind).toLowerCase();
        const metadataDetail = candidate.schema ? `${candidate.schema} · ${kind}` : candidate.kind;
        return {
          ...table,
          detail: table.detail ? `${metadataDetail}  ${table.detail}` : metadataDetail,
          oraclePopupDetail: [kind === "table" ? undefined : kind, table.detail].filter(Boolean).join("  "),
          applyName: completionCandidateApplyName(candidate.name, candidate.schema, preferredSchema),
          boost: completionCandidateSchemaBoost(candidate.schema, preferredSchema),
        };
      });
  }

  function completionAssistantObjects(candidates: CompletionAssistantCandidate[], preferredSchema?: string, oracleMetadata = false): SqlCompletionObject[] {
    return candidates
      .map((candidate): SqlCompletionObject | null => {
        const candidateType = candidate.data_type?.toUpperCase();
        const type = candidate.kind === "procedure" ? "procedure" : candidate.kind === "function" ? "function" : candidate.kind === "sequence" ? "sequence" : candidate.kind === "object" && candidateType === "PACKAGE" ? "package" : null;
        if (!type) return null;
        const dataType = candidate.data_type && !["FUNCTION", "PROCEDURE", "PACKAGE", "SEQUENCE"].includes(candidateType ?? "") ? candidate.data_type : undefined;
        return {
          name: candidate.name,
          schema: candidate.schema ?? undefined,
          type,
          parentSchema: candidate.parent_schema ?? undefined,
          parentName: candidate.parent_name ?? undefined,
          dataType,
          signature: candidate.signature ?? undefined,
          routineId: candidate.routine_id ?? undefined,
          comment: candidate.comment ?? null,
          applyName: completionCandidateApplyName(candidate.name, candidate.schema, preferredSchema),
          boost: oracleMetadata ? completionCandidateSchemaBoost(candidate.schema, preferredSchema) : completionRoutineSchemaBoost(candidate.schema, preferredSchema),
        };
      })
      .filter((object): object is SqlCompletionObject => object != null);
  }

  function completionRoutineSchemaBoost(schema: string | null | undefined, preferredSchema?: string): number {
    if (schema && preferredSchema && schema.toLowerCase() === preferredSchema.toLowerCase()) return 1000;
    if (schema?.toUpperCase() === "PUBLIC") return 600;
    return 0;
  }

  function completionAssistantIdentifierMatches(candidate: string, requested: string, quoted?: boolean): boolean {
    return quoted ? candidate === requested : candidate.toLowerCase() === requested.toLowerCase();
  }

  function completionAssistantColumns(candidates: CompletionAssistantCandidate[], table: string, schema?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): SqlCompletionColumn[] {
    const requestedSchema = schema?.trim();
    return candidates
      .filter((candidate) => {
        if (candidate.kind !== "column") return false;
        const parentName = candidate.parent_name?.trim();
        if (parentName && !completionAssistantIdentifierMatches(parentName, table, context?.tableQuoted)) return false;
        const parentSchema = candidate.parent_schema?.trim() || candidate.schema?.trim();
        if (requestedSchema && parentSchema && !completionAssistantIdentifierMatches(parentSchema, requestedSchema, context?.schemaQuoted)) return false;
        return true;
      })
      .map((candidate) => ({
        name: candidate.name,
        table: candidate.parent_name ?? table,
        schema: candidate.parent_schema ?? candidate.schema ?? schema,
        dataType: candidate.data_type ?? undefined,
        comment: candidate.comment ?? null,
      }));
  }

  /**
   * The completion assistant matches names by prefix only, while the warm local
   * index also matches substrings. Without widening, the very first fuzzy lookup
   * of a connection (empty local index) returns far fewer candidates than the
   * same lookup once the index is warm. Widening to a substring search keeps the
   * two paths consistent whenever the prefix search left room in the result list.
   */
  function shouldWidenCompletionMatch(filter: string, resultCount: number, limit?: number): boolean {
    if (filter.trim().length < 3) return false;
    return limit === undefined || resultCount < limit;
  }

  async function listCompletionAssistantTables(
    connectionId: string,
    database: string,
    filter: string,
    limit?: number,
    schema?: string,
    globalSearch = false,
    currentSchema?: string,
    requestRevision = completionCacheRevision(connectionId, database),
    matchMode: CompletionAssistantMatchMode = "prefix",
    options: CompletionRequestOptions = {},
  ): Promise<SqlCompletionTable[]> {
    const oracleAssistant = isOracleCompletionDatabase(getConfig(connectionId)?.db_type);
    const effectiveSchema = globalSearch ? undefined : schema?.trim() || currentSchema?.trim() || undefined;
    const preferredSchema = oracleAssistant ? (globalSearch ? completionPreferredSchema(connectionId, currentSchema) : (schema ?? currentSchema)) : effectiveSchema;
    const objectKinds: CompletionAssistantObjectKind[] = ["table", "view"];
    const response = await completionAssistantSearch(
      {
        connection_id: connectionId,
        database,
        schema: preferredSchema ?? null,
        object_kinds: objectKinds,
        mask: filter.trim(),
        max_results: limit ?? 200,
        global_search: globalSearch,
        parent_schema: globalSearch ? null : oracleAssistant ? (schema ?? null) : (effectiveSchema ?? null),
        match_mode: matchMode,
      },
      requestRevision,
      options,
    );
    if (options.requireComplete && response.incomplete) throw new Error("Completion metadata is incomplete");
    const tables = completionAssistantTables(response.candidates, preferredSchema, oracleAssistant);
    if (requestRevision === completionCacheRevision(connectionId, database)) indexCompletionTables(connectionId, database, schema, tables);
    return tables;
  }

  async function listCompletionAssistantObjects(
    connectionId: string,
    database: string,
    filter: string,
    limit: number | undefined,
    schema: string | undefined,
    parentName: string | undefined,
    globalSearch: boolean,
    currentSchema: string | undefined,
    objectKinds: CompletionAssistantObjectKind[],
    caseSensitive: boolean,
    matchMode: CompletionAssistantMatchMode = "prefix",
    requestRevision = completionCacheRevision(connectionId, database),
    options: { requireComplete?: boolean } = {},
    onRemote?: CompletionRemoteObserver,
  ): Promise<SqlCompletionObject[]> {
    const databaseType = getConfig(connectionId)?.db_type;
    const oracleAssistant = isOracleCompletionDatabase(databaseType);
    const requestedSchema = schema?.trim() || currentSchema?.trim() || undefined;
    const sequenceOnly = objectKinds.length === 1 && objectKinds[0] === "sequence";
    const preferredSchema = oracleAssistant ? completionPreferredSchema(connectionId, currentSchema) : requestedSchema || (!sequenceOnly && databaseType === "postgres" ? "public" : databaseType === "mysql" ? database : undefined);
    const response = await completionAssistantSearch(
      {
        connection_id: connectionId,
        database,
        schema: oracleAssistant ? (preferredSchema ?? null) : (requestedSchema ?? null),
        object_kinds: objectKinds,
        mask: filter.trim(),
        case_sensitive: caseSensitive,
        max_results: limit ?? 200,
        global_search: globalSearch,
        parent_schema: globalSearch || sequenceOnly ? null : (schema ?? null),
        parent_name: parentName ?? null,
        match_mode: matchMode,
      },
      requestRevision,
      { onRemote },
    );
    if (options.requireComplete && response.incomplete) throw new Error("Completion metadata is incomplete");
    if (databaseType === "oceanbase-oracle" && response.fallback_used) throw new Error("OceanBase agent does not support filtered routine completion");
    const objects = completionAssistantObjects(response.candidates, preferredSchema, oracleAssistant).map((object) => ({
      ...object,
      applyName: databaseType === "oceanbase-oracle" ? undefined : databaseType === "sqlserver" && object.schema ? `${object.schema}.${object.name}` : object.applyName,
    }));
    if (requestRevision === completionCacheRevision(connectionId, database)) indexCompletionObjects(connectionId, database, schema, objects);
    return objects;
  }

  async function listCompletionAssistantColumns(
    connectionId: string,
    database: string,
    table: string,
    schema?: string,
    context?: { tableQuoted?: boolean; schemaQuoted?: boolean },
    requestRevision = completionCacheRevision(connectionId, database),
    options: CompletionRequestOptions = {},
  ): Promise<SqlCompletionColumn[]> {
    const response = await completionAssistantSearch(
      {
        connection_id: connectionId,
        database,
        schema: schema ?? null,
        object_kinds: ["column"],
        mask: "",
        case_sensitive: Boolean(context?.tableQuoted || context?.schemaQuoted),
        max_results: 500,
        parent_schema: schema ?? null,
        parent_name: table,
        match_mode: "prefix",
      },
      requestRevision,
      options,
    );
    if (options.requireComplete && response.incomplete) throw new Error("Completion metadata is incomplete");
    // A bounded assistant result cannot serve SELECT/INSERT field expansion.
    if (response.incomplete || response.candidates.length >= 500) return [];
    const columns = completionAssistantColumns(response.candidates, table, schema, context);
    if (columns.length > 0 && requestRevision === completionCacheRevision(connectionId, database)) indexCompletionColumns(connectionId, database, table, schema, columns, undefined, context);
    return columns;
  }

  function completionNameSegments(name: string): string[] {
    return name
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .split(/[\s_.:-]+/)
      .map((segment) => segment.trim().toLowerCase())
      .filter(Boolean);
  }

  function orderedSubsequenceScore(text: string, filter: string): number {
    let index = 0;
    let gaps = 0;
    for (const ch of filter) {
      const found = text.indexOf(ch, index);
      if (found < 0) return -1;
      gaps += found - index;
      index = found + 1;
    }
    return 1_000 - gaps - text.length;
  }

  function textMatchScore(text: string, normalized: string): number {
    if (!normalized) return 0;
    if (text === normalized) return 9_000 - text.length;
    if (text.startsWith(normalized)) return 7_500 - text.length;
    const segments = completionNameSegments(text);
    if (segments.some((segment) => segment.startsWith(normalized))) return 7_200 - text.length;
    const acronym = segments.map((segment) => segment[0]).join("");
    if (acronym === normalized) return 7_100 - text.length;
    if (acronym.startsWith(normalized)) return 6_900 - text.length;
    // DataGrip-style pinyin initials for Han names, e.g. "zzj" → 总租金,
    // including ordered subsequences like "zj" → 总租金.
    if (/^[a-z0-9]+$/.test(normalized) && containsHan(text)) {
      const pinyinInitials = pinyinFirstLetters(text);
      if (pinyinInitials === normalized) return 7_050 - text.length;
      if (pinyinInitials.startsWith(normalized)) return 6_850 - text.length;
      const subsequence = orderedSubsequenceSpan(pinyinInitials, normalized);
      if (subsequence) return 5_000 - subsequence.first * 30 - subsequence.span * 10 - text.length;
    }
    if (normalized.length <= segments.length && segments.every((segment, index) => segment.startsWith(normalized[index] ?? ""))) return 6_700 - text.length;
    if (text.includes(normalized)) return 4_000 - text.length;
    const subsequenceScore = orderedSubsequenceScore(text, normalized);
    return subsequenceScore;
  }

  function tableMatchScore(table: SqlCompletionTable, filter: string, preferredSchema?: string): number {
    const text = table.name.toLowerCase();
    const schema = table.schema?.toLowerCase();
    const normalized = filter.trim().toLowerCase();
    const score = schema && preferredSchema && schema === preferredSchema.toLowerCase() ? 10_000 : 0;
    if (!normalized) return score;

    const nameScore = textMatchScore(text, normalized);
    const comment = table.comment?.trim() || tableCommentFromDetail(table.detail);
    const commentScore = comment ? textMatchScore(comment.toLowerCase(), normalized) : -1;

    const bestScore = Math.max(nameScore, commentScore > 0 ? commentScore - 50 : -1);
    return bestScore < 0 ? -1 : score + bestScore;
  }

  function objectMatchScore(object: SqlCompletionObject, filter: string, preferredSchema?: string): number {
    const tableLike: SqlCompletionTable = { name: object.name, schema: object.schema, comment: object.comment };
    return tableMatchScore(tableLike, filter, preferredSchema);
  }

  function indexCompletionTables(connectionId: string, database: string, schema: string | undefined, tables: SqlCompletionTable[], catalog?: string) {
    const groups = new Map<string, SqlCompletionTable[]>();
    for (const table of tables) {
      const tableSchema = table.schema ?? schema;
      const tableCatalog = table.catalog ?? catalog;
      const key = completionTableScopeKey(connectionId, database, tableSchema, tableCatalog);
      const list = groups.get(key) ?? [];
      list.push({ ...table, catalog: tableCatalog, schema: tableSchema });
      groups.set(key, list);
    }
    for (const [key, group] of groups) {
      const previous = completionTableIndex.get(key)?.tables ?? [];
      touchCompletionIndex(completionTableIndex, key, {
        tables: dedupeCompletionTables([...previous, ...group], isOracleCompletionDatabase(effectiveDatabaseTypeForConnection(getConfig(connectionId)))),
      });
    }
  }

  function indexCompletionObjects(connectionId: string, database: string, schema: string | undefined, objects: SqlCompletionObject[]) {
    const groups = new Map<string, SqlCompletionObject[]>();
    for (const object of objects) {
      const objectSchema = object.schema ?? schema;
      const key = completionScopeKey(connectionId, database, objectSchema);
      const list = groups.get(key) ?? [];
      list.push({ ...object, schema: objectSchema });
      groups.set(key, list);
    }
    for (const [key, group] of groups) {
      const previous = completionObjectIndex.get(key)?.objects ?? [];
      touchCompletionIndex(completionObjectIndex, key, {
        objects: dedupeCompletionObjects([...previous, ...group]),
      });
    }
  }

  function indexCompletionColumns(connectionId: string, database: string, table: string, schema: string | undefined, columns: SqlCompletionColumn[], catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }) {
    touchCompletionIndex(completionColumnIndex, completionColumnsKey(connectionId, database, table, schema, catalog, context), {
      columns,
    });
  }

  function indexCompletionColumnPrefix(connectionId: string, database: string, table: string, schema: string | undefined, prefix: string, columns: SqlCompletionColumn[], complete: boolean, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }) {
    touchCompletionIndex(completionColumnPrefixIndex, completionColumnPrefixKey(connectionId, database, table, schema, prefix, catalog, context), { columns, complete });
  }

  function sqlCompletionForeignKeys(foreignKeys: ForeignKeyInfo[]): SqlCompletionForeignKey[] {
    return foreignKeys.map((foreignKey) => ({
      name: foreignKey.name,
      column: foreignKey.column,
      ref_schema: foreignKey.ref_schema,
      ref_table: foreignKey.ref_table,
      ref_column: foreignKey.ref_column,
    }));
  }

  function indexCompletionForeignKeys(connectionId: string, database: string, table: string, schema: string | undefined, foreignKeys: SqlCompletionForeignKey[], catalog?: string) {
    touchCompletionIndex(completionForeignKeyIndex, completionForeignKeysKey(connectionId, database, table, schema, catalog), {
      foreignKeys,
    });
  }

  function lookupLocalCompletionTables(connectionId: string, database: string, filter = "", limit?: number, schema?: string, catalog?: string, oracleScope?: OracleCompletionTableScope): SqlCompletionTable[] {
    const covered = lookupCompleteCompletionTables(connectionId, database, filter, limit, schema, false, catalog, oracleScope);
    if (covered !== undefined) return covered;
    const matchAnyDatabase = connectionUsesConnectionRootSchemaMode(getConfig(connectionId));
    let indexedTables: SqlCompletionTable[];
    if (matchAnyDatabase) {
      // Connection-root-schema engines (Oracle, Dameng, OceanBase Oracle) share one database
      // even when tabs and sidebar tree nodes carry different database labels ("" vs schema vs service).
      const connectionPrefix = `${connectionId}:`;
      const preferredCatalog = catalog?.toLowerCase() ?? "";
      const preferredSchema = oracleScope ? undefined : schema?.toLowerCase();
      indexedTables = [...completionTableIndex.entries()]
        .filter(([key]) => key.startsWith(connectionPrefix))
        .flatMap(([, entry]) => entry.tables)
        .filter((table) => (table.catalog?.toLowerCase() ?? "") === preferredCatalog && (!preferredSchema || table.schema?.toLowerCase() === preferredSchema));
    } else {
      const scopePrefix = `${connectionId}:${database}:${catalog?.toLowerCase() ?? ""}:`;
      const allScopes = [...completionTableIndex.entries()].filter(([key]) => key.startsWith(scopePrefix)).map(([, entry]) => entry);
      const preferred = schema ? completionTableIndex.get(completionTableScopeKey(connectionId, database, schema, catalog)) : undefined;
      const scopes = schema && !oracleScope ? (preferred ? [preferred] : []) : allScopes;
      indexedTables = scopes.flatMap((entry) => entry.tables);
    }
    const treeTables = completionTablesFromTree(toRaw(treeNodes.value), connectionId, database, oracleScope ? undefined : schema, catalog, { matchAnyDatabase });
    return rankCompletionTables(indexedTables.concat(treeTables), filter, limit ?? 200, schema, oracleScope, isOracleCompletionDatabase(effectiveDatabaseTypeForConnection(getConfig(connectionId))));
  }

  function lookupCompleteCompletionTables(connectionId: string, database: string, filter = "", limit = 200, schema?: string, globalSearch = false, catalog?: string, oracleScope?: OracleCompletionTableScope): SqlCompletionTable[] | undefined {
    const complete = dorisCompletionTableLists.get(dorisCompletionTableListKey(connectionId, database, catalog));
    if (complete) return rankCompletionTables(complete.tables, filter, limit);
    const directory = completionTableDirectory(connectionId, database, schema, globalSearch, catalog, oracleScope);
    if (!directory) return undefined;
    return rankCompletionTables(directory.tables, filter, limit, schema, oracleScope, isOracleCompletionDatabase(effectiveDatabaseTypeForConnection(getConfig(connectionId))));
  }

  function completionTableDirectory(connectionId: string, database: string, schema: string | undefined, globalSearch: boolean, catalog: string | undefined, oracleScope: OracleCompletionTableScope | undefined, includePending = false) {
    if (globalSearch) return undefined;
    const config = getConfig(connectionId);
    const owner = oracleScope?.schema ?? schema;
    // Without a verified owner, an unqualified schema-aware lookup may span
    // multiple namespaces. A completed page in one of them is insufficient.
    if (!config || (isSchemaAwareDatabase(connectionId) && !owner)) return undefined;
    const tableKinds = new Set(["TABLE", "VIEW", "MATERIALIZED_VIEW", "SYNONYM"]);
    const owners = oracleScope?.includePublicSynonyms && owner !== "PUBLIC" ? [owner, "PUBLIC"] : [owner];
    const tables: SqlCompletionTable[] = [];
    const pages = new Set<RelationalDirectoryPage>();
    for (const namespace of owners) {
      const kinds = sidebarObjectTypesForScope(config, database, namespace).filter((kind) => tableKinds.has(kind) && (!oracleScope || namespace !== "PUBLIC" || kind === "SYNONYM"));
      if (!kinds.length) return undefined;
      const uncovered = new Set(kinds);
      const matches = ({ source, filter }: RelationalDirectoryScope) => {
        const sameDatabase = source.database === database || (config.database === database && connectionUsesVisibleSchemaFilter(config) && source.database === namespace);
        return source.connectionId === connectionId && sameDatabase && source.schema === namespace && source.catalog === catalog && !source.linkedServer && !source.linkedCatalog && !source.linkedSchema && filter === undefined;
      };
      for (const directory of completeRelationalDirectories.values()) {
        if (!matches(directory) || !directory.current()) continue;
        for (const kind of kinds) if (directory.types.includes(kind)) uncovered.delete(kind);
        const metadata = directory.objects.filter((object) => tableKinds.has(object.object_type)).map((object) => ({ name: object.name, table_type: object.object_type, comment: object.comment }));
        for (const table of tableInfosToCompletionTables(metadata, namespace, catalog)) tables.push(table);
      }
      if (includePending && uncovered.size > 0) {
        for (const [id, page] of relationalDirectoryPages) {
          if (!page.progress || !matches(page.progress) || !page.isCurrent(id)) continue;
          const covers = kinds.filter((kind) => uncovered.has(kind) && page.progress!.types.includes(kind));
          if (!covers.length) continue;
          for (const kind of covers) uncovered.delete(kind);
          pages.add(page);
        }
      }
      if (uncovered.size > 0) return undefined;
    }
    return { tables, pages };
  }

  async function waitForCompletionTableDirectory(
    connectionId: string,
    database: string,
    schema: string | undefined,
    globalSearch: boolean,
    catalog: string | undefined,
    oracleScope: OracleCompletionTableScope | undefined,
    onRemote?: CompletionRemoteObserver,
  ): Promise<SqlCompletionTable[] | undefined> {
    const awaited = new Set<RelationalDirectoryPage>();
    while (true) {
      const directory = completionTableDirectory(connectionId, database, schema, globalSearch, catalog, oracleScope, true);
      if (!directory || directory.pages.size === 0) return directory?.tables;
      const pages = [...directory.pages].filter((page) => !awaited.has(page));
      if (!pages.length) return undefined;
      await Promise.all(
        pages.map(async (page) => {
          awaited.add(page);
          const progress = page.progress!;
          if (onRemote) {
            progress.observers.add(onRemote);
            if (progress.request) onRemote(progress.request);
          }
          try {
            await relationalNavigationQueue.enqueue(page.key, page.read, true);
          } catch {
            // A failed shared directory still permits the normal metadata lookup.
          } finally {
            if (onRemote) progress.observers.delete(onRemote);
          }
        }),
      );
    }
  }

  function rankCompletionTables(tables: SqlCompletionTable[], filter: string, limit: number, schema?: string, oracleScope?: OracleCompletionTableScope, preserveOracleIdentity = false): SqlCompletionTable[] {
    const ranked = (oracleScope ? oracleCompletionTablesForScope(tables, oracleScope) : tables)
      .map((table) => ({ table, score: tableMatchScore(table, filter, schema) }))
      .filter((entry) => entry.score >= 0)
      .sort((a, b) => b.score - a.score || a.table.name.localeCompare(b.table.name));
    return dedupeCompletionTables(
      ranked.map((entry) => entry.table),
      preserveOracleIdentity,
    ).slice(0, limit);
  }

  function lookupLocalCompletionObjects(connectionId: string, database: string, filter = "", limit?: number, schema?: string): SqlCompletionObject[] {
    const allScopes = [...completionObjectIndex.entries()].filter(([key]) => key.startsWith(`${connectionId}:${database}:`)).map(([, entry]) => entry);
    const preferred = schema ? completionObjectIndex.get(completionScopeKey(connectionId, database, schema)) : undefined;
    const scopes = schema ? (preferred ? [preferred] : []) : allScopes;
    const ranked = scopes
      .flatMap((entry) => entry?.objects ?? [])
      .filter((object) => getConfig(connectionId)?.db_type !== "oceanbase-oracle" || !schema || object.schema === schema)
      .map((object) => ({ object, score: objectMatchScore(object, filter, schema) }))
      .filter((entry) => entry.score >= 0)
      .sort((a, b) => b.score - a.score || a.object.name.localeCompare(b.object.name));
    return dedupeCompletionObjects(ranked.map((entry) => entry.object)).slice(0, limit ?? 200);
  }

  function lookupLocalCompletionSchemas(connectionId: string, database: string, filter = "", limit = 50): string[] {
    const config = getConfig(connectionId);
    const matchAnyDatabase = connectionUsesConnectionRootSchemaMode(config);
    const cached = oracleMaintainedSchemaReads.get(connectionId);
    const oracleMaintainedSchemas = cached && config && cached.token === oracleSchemaToken(connectionId, config) ? cached.names : undefined;
    const schemas = dedupeCompletionQualifierNames([...(schemaListCache.value[`${connectionId}:${database}`] ?? []), ...completionSchemasFromTree(treeNodes.value, connectionId, database, { matchAnyDatabase })]);
    const normalized = filter.trim().toLowerCase();
    return filterSchemaNamesForConnection(schemas, config, database, { oracleMaintainedSchemas })
      .filter((schema) => fuzzyTextMatch(schema, normalized))
      .sort((a, b) => tableMatchScore({ name: b }, normalized) - tableMatchScore({ name: a }, normalized))
      .slice(0, limit);
  }

  function lookupLocalCompletionDatabases(connectionId: string, filter = "", limit = 50): string[] {
    const databases = completionDatabasesCache.value[connectionId] ?? databaseNamesFromTree(connectionId);
    const normalized = filter.trim().toLowerCase();
    return databases
      .filter((database) => fuzzyTextMatch(database, normalized))
      .sort((a, b) => tableMatchScore({ name: b }, normalized) - tableMatchScore({ name: a }, normalized))
      .slice(0, limit);
  }

  function dedupeCompletionQualifierNames(names: string[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const name of names) {
      const normalized = name.trim();
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(normalized);
    }
    return result;
  }

  function lookupLocalCompletionColumns(connectionId: string, database: string, table: string, schema?: string, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): SqlCompletionColumn[] {
    const indexed = completionColumnIndex.get(completionColumnsKey(connectionId, database, table, schema, catalog, context));
    if (indexed) return indexed.columns;
    const config = getConfig(connectionId);
    const databaseType = effectiveDatabaseTypeForConnection(config);
    if (!schema || !isOracleCompletionDatabase(databaseType)) return [];
    const owner = context?.schemaQuoted === false ? schema.toUpperCase() : schema;
    const tableName = context?.tableQuoted === false ? table.toUpperCase() : table;
    const request = { connectionId, database, schema: owner, tableName, databaseType, catalog, driverProfile: config?.driver_profile };
    const treeUsesOwnerAsDatabase = config?.database === database && connectionUsesVisibleSchemaFilter(config);
    const cached = getCachedTableColumns(request) ?? (treeUsesOwnerAsDatabase ? getCachedTableColumns({ ...request, database: owner }) : undefined);
    return cached?.columns.map((column) => ({ name: column.name, table: tableName, schema: owner, dataType: column.data_type, isNullable: column.is_nullable, comment: column.comment })) ?? [];
  }

  function completionColumnPrefixEntry(connectionId: string, database: string, table: string, schema: string | undefined, prefix: string, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): { columns: SqlCompletionColumn[]; complete: boolean } | undefined {
    const normalizedPrefix = prefix.trim().toLowerCase();
    const exact = completionColumnPrefixIndex.get(completionColumnPrefixKey(connectionId, database, table, schema, normalizedPrefix, catalog, context));
    if (exact) return exact;

    const marker = `${completionColumnsKey(connectionId, database, table, schema, catalog, context)}:prefix:`;
    let reusable: { prefix: string; columns: SqlCompletionColumn[] } | undefined;
    for (const [key, entry] of completionColumnPrefixIndex) {
      if (!entry.complete || !key.startsWith(marker)) continue;
      const cachedPrefix = key.slice(marker.length);
      if (!normalizedPrefix.startsWith(cachedPrefix) || (reusable && cachedPrefix.length <= reusable.prefix.length)) continue;
      reusable = { prefix: cachedPrefix, columns: entry.columns };
    }
    if (!reusable) return undefined;
    return {
      columns: reusable.columns.filter((column) => column.name.toLowerCase().startsWith(normalizedPrefix) || Boolean(column.comment?.toLowerCase().startsWith(normalizedPrefix))),
      complete: true,
    };
  }

  function lookupLocalCompletionColumnsByPrefix(connectionId: string, database: string, table: string, schema: string | undefined, prefix: string, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }): SqlCompletionColumn[] {
    return completionColumnPrefixEntry(connectionId, database, table, schema, prefix, catalog, context)?.columns ?? [];
  }

  function lookupLocalCompletionForeignKeys(connectionId: string, database: string, table: string, schema?: string, catalog?: string): SqlCompletionForeignKey[] {
    return completionForeignKeyIndex.get(completionForeignKeysKey(connectionId, database, table, schema, catalog))?.foreignKeys ?? [];
  }

  async function listCompletionColumnsByPrefix(connectionId: string, database: string, table: string, schema: string | undefined, prefix: string, catalog?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }, onRemote?: CompletionRemoteObserver): Promise<SqlCompletionColumn[]> {
    const normalizedPrefix = prefix.trim();
    if (normalizedPrefix.length < 2) return [];
    const databaseType = effectiveDatabaseTypeForConnection(getConfig(connectionId));
    if (databaseType !== "postgres" && databaseType !== "mysql") return [];
    const completionTable = table;
    const completionSchema = schema?.trim() || (databaseType === "mysql" ? database : undefined);
    const cacheKey = completionColumnPrefixKey(connectionId, database, completionTable, completionSchema, normalizedPrefix, catalog, context);
    const cached = completionColumnPrefixEntry(connectionId, database, completionTable, completionSchema, normalizedPrefix, catalog, context);
    if (cached) return cached.columns;
    const requestRevision = completionCacheRevision(connectionId, database);
    return withCompletionInFlight(
      `column-prefix:${requestRevision}:${cacheKey}`,
      async (track) => {
        const existing = completionColumnPrefixIndex.get(cacheKey);
        if (existing) return existing.columns;
        await ensureConnected(connectionId);
        const response = await completionAssistantSearch(
          {
            connection_id: connectionId,
            database,
            schema: completionSchema ?? null,
            object_kinds: ["column"],
            mask: normalizedPrefix,
            max_results: 128,
            parent_schema: completionSchema ?? null,
            parent_name: completionTable,
            match_mode: "prefix",
          },
          requestRevision,
          { onRemote: track },
        );
        const columns = completionAssistantColumns(response.candidates, completionTable, completionSchema, context);
        if (requestRevision === completionCacheRevision(connectionId, database)) {
          indexCompletionColumnPrefix(connectionId, database, completionTable, completionSchema, normalizedPrefix, columns, !response.incomplete, catalog, context);
        }
        return columns;
      },
      { scope: completionLimiterScope(connectionId, database), kind: "column-prefix" },
      onRemote,
    );
  }

  function databaseNamesFromTree(connectionId: string): string[] {
    const node = findConnectionNode(connectionId);
    if (!node?.children) return [];
    const seen = new Set<string>();
    const names: string[] = [];
    for (const child of node.children) {
      if (child.type !== "database" || !child.database) continue;
      const key = child.database.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(child.database);
    }
    return names;
  }

  async function listCompletionDatabases(connectionId: string, onRemote?: CompletionRemoteObserver): Promise<string[]> {
    if (completionDatabasesCache.value[connectionId]) {
      return completionDatabasesCache.value[connectionId];
    }
    return withCompletionInFlight(
      `${connectionId}:completion-databases`,
      async (track) => {
        await ensureConnected(connectionId);
        const config = getConfig(connectionId);
        const fingerprint = config ? connectionConfigFingerprint(config) : undefined;
        const revision = connectionStateRevision(connectionId);
        const generation = metadataGenerationFor(connectionId);
        const databases = await track(api.listDatabases(connectionId));
        const current = getConfig(connectionId);
        if (!current || !connectedIds.value.has(connectionId) || revision !== connectionStateRevision(connectionId) || generation !== metadataGenerationFor(connectionId) || fingerprint !== connectionConfigFingerprint(current)) return [];
        setDatabaseCompatibilityModesFromDatabases(connectionId, databases);
        completionDatabasesCache.value[connectionId] = filterDatabaseNamesForConnection(
          databases.map((database) => database.name),
          current,
        );
        evictOldestCacheEntries(completionDatabasesCache.value, COMPLETION_CACHE_MAX);
        return completionDatabasesCache.value[connectionId];
      },
      { scope: completionLimiterScope(connectionId), kind: "databases" },
      onRemote,
    );
  }

  async function getSqlServerCompletionContext(connectionId: string, database: string): Promise<SqlServerCompletionContext> {
    const cacheKey = `${connectionId}:${database}`;
    if (sqlServerCompletionContextCache.value[cacheKey]) {
      return sqlServerCompletionContextCache.value[cacheKey];
    }
    return withCompletionInFlight(`${cacheKey}:sqlserver-completion-context`, async () => {
      await ensureConnected(connectionId);
      const context = await api.getSqlServerCompletionContext(connectionId, database);
      sqlServerCompletionContextCache.value[cacheKey] = context;
      evictOldestCacheEntries(sqlServerCompletionContextCache.value, COMPLETION_CACHE_MAX);
      return context;
    });
  }

  async function listCompletionSchemas(connectionId: string, database: string, onRemote?: CompletionRemoteObserver): Promise<string[]> {
    const config = getConfig(connectionId);
    const fingerprint = config ? connectionConfigFingerprint(config) : undefined;
    const showSystemSchemas = config?.show_system_schemas === true;
    const revision = schemaChoiceRevision(connectionId, database);
    const generation = metadataGenerationFor(connectionId, database);
    const connectionRevision = connectionStateRevision(connectionId);
    const [schemas, oracleMaintainedSchemas] = await Promise.all([readSharedSchemaInfos(connectionId, database, false, true, false, onRemote), readOracleMaintainedSchemas(connectionId, database, false, false)]);
    const currentConfig = getConfig(connectionId);
    if (
      revision !== schemaChoiceRevision(connectionId, database) ||
      generation !== metadataGenerationFor(connectionId, database) ||
      connectionRevision !== connectionStateRevision(connectionId) ||
      showSystemSchemas !== (currentConfig?.show_system_schemas === true) ||
      fingerprint !== (currentConfig ? connectionConfigFingerprint(currentConfig) : undefined)
    )
      return [];
    return filterSchemaNamesForConnection(
      schemas.map((schema) => schema.name),
      currentConfig,
      database,
      { oracleMaintainedSchemas },
    );
  }

  async function listElasticsearchCompletionIndices(connectionId: string, database: string): Promise<string[]> {
    const cacheKey = `${connectionId}:${database}`;
    if (elasticsearchCompletionIndicesCache.value[cacheKey]) {
      return elasticsearchCompletionIndicesCache.value[cacheKey];
    }
    await ensureConnected(connectionId);
    const indices = await api.elasticsearchListIndices(connectionId);
    elasticsearchCompletionIndicesCache.value[cacheKey] = indices;
    evictOldestCacheEntries(elasticsearchCompletionIndicesCache.value, COMPLETION_CACHE_MAX);
    return elasticsearchCompletionIndicesCache.value[cacheKey];
  }

  async function listElasticsearchCompletionFields(connectionId: string, index: string): Promise<ElasticsearchCompletionField[]> {
    if (!index) return [];
    const cacheKey = `${connectionId}:${index}`;
    const cached = elasticsearchCompletionFieldsCache.value[cacheKey];
    if (cached) return cached;
    return withCompletionInFlight(`${cacheKey}:es-fields`, async () => {
      await ensureConnected(connectionId);
      const mapping = await api.elasticsearchGetIndexMetadata(connectionId, index, "mapping");
      const fields = flattenElasticsearchMappingFields(mapping);
      elasticsearchCompletionFieldsCache.value[cacheKey] = fields;
      evictOldestCacheEntries(elasticsearchCompletionFieldsCache.value, COMPLETION_CACHE_MAX);
      return fields;
    });
  }

  // Upper bound on cached key names per db, to keep completion memory bounded
  // (Redis can hold far more keys than we ever want resident for autocomplete).
  const REDIS_COMPLETION_KEYS_MAX = 1000;
  // `\\xNN` is binary only when it has an even number of preceding slashes.
  const BINARY_REDIS_KEY_ESCAPE = /(^|[^\\])(?:\\\\)*\\x[0-9a-f]{2}/i;

  async function listRedisCompletionKeys(connectionId: string, database: string): Promise<string[]> {
    if (!database) return [];
    const cacheKey = `${connectionId}:${database}`;
    const cached = redisCompletionKeysCache.value[cacheKey];
    if (cached) return cached;
    return withCompletionInFlight(`${cacheKey}:redis-keys`, async () => {
      await ensureConnected(connectionId);
      const pageSize = getConfig(connectionId)?.redis_scan_page_size ?? REDIS_SCAN_PAGE_SIZE_DEFAULT;
      // Bounded multi-round SCAN: trade coverage for latency/memory safety.
      const result = await api.redisScanKeysBatch(connectionId, Number(database), 0, "*", pageSize, 6, false);
      const keys = result.keys
        .map((key) => key.key_display)
        .filter((key) => !BINARY_REDIS_KEY_ESCAPE.test(key))
        .slice(0, REDIS_COMPLETION_KEYS_MAX);
      redisCompletionKeysCache.value[cacheKey] = keys;
      evictOldestCacheEntries(redisCompletionKeysCache.value, COMPLETION_CACHE_MAX);
      return keys;
    });
  }

  async function listRedisCompletionCommandDocs(connectionId: string, database: string): Promise<RedisCommandDocumentation[]> {
    const cached = redisCommandDocsCache.value[connectionId];
    if (cached) return cached;
    return withCompletionInFlight(`${connectionId}:redis-command-docs`, async () => {
      const generation = redisCommandDocsCacheGeneration.get(connectionId) ?? 0;
      await ensureConnected(connectionId);
      const db = Number.parseInt(database, 10) || 0;
      let docs: RedisCommandDocumentation[];
      try {
        // Redis recommends COMMAND DOCS for complete, version-aware client metadata.
        const docsResult = await api.redisExecuteCommand(connectionId, db, "COMMAND DOCS");
        docs = parseRedisCommandDocumentation(docsResult.value);
        try {
          const catalogResult = await api.redisExecuteCommand(connectionId, db, "COMMAND");
          docs = mergeRedisCommandDocumentation(docs, parseRedisCommandCatalog(catalogResult.value));
        } catch {
          // Documentation still provides useful grammar when COMMAND is restricted.
        }
      } catch (docsError) {
        // Redis before 7.0 lacks COMMAND DOCS; COMMAND still reports its actual command inventory.
        try {
          const result = await api.redisExecuteCommand(connectionId, db, "COMMAND");
          docs = parseRedisCommandCatalog(result.value);
        } catch {
          throw docsError;
        }
      }
      if ((redisCommandDocsCacheGeneration.get(connectionId) ?? 0) === generation) {
        redisCommandDocsCache.value[connectionId] = docs;
        evictOldestCacheEntries(redisCommandDocsCache.value, COMPLETION_CACHE_MAX);
      }
      return docs;
    });
  }

  async function listMongoCompletionCollections(connectionId: string, database: string): Promise<string[]> {
    if (!database) return [];
    const cacheKey = `${connectionId}:${database}`;
    const cached = mongoCompletionCollectionsCache.value[cacheKey];
    if (cached) return cached;
    return withCompletionInFlight(`${cacheKey}:mongo-collections`, async () => {
      await ensureConnected(connectionId);
      const collections = sortSidebarNames((await api.mongoListCollections(connectionId, database)).map((c) => c.name));
      mongoCompletionCollectionsCache.value[cacheKey] = collections;
      evictOldestCacheEntries(mongoCompletionCollectionsCache.value, COMPLETION_CACHE_MAX);
      return collections;
    });
  }

  async function listMongoCompletionFields(connectionId: string, database: string, collection: string): Promise<MongoCompletionField[]> {
    if (!database || !collection) return [];
    const cacheKey = `${connectionId}:${database}:${collection}`;
    const cached = mongoCompletionFieldsCache.value[cacheKey];
    if (cached) return cached;
    return withCompletionInFlight(`${cacheKey}:mongo-fields`, async () => {
      await ensureConnected(connectionId);
      let result;
      try {
        result = await api.mongoAggregateDocuments(connectionId, database, collection, '[{"$sample":{"size":100}}]', 100, JSON.stringify({ maxTimeMS: 5000 }));
      } catch {
        // Field inference needs only the sample, so skip the separate collection count.
        result = await api.mongoFindDocuments(connectionId, database, collection, 0, 100, "{}", undefined, undefined, undefined, undefined, false);
      }
      const sampled = result.extended_documents?.length === result.documents.length ? result.extended_documents : result.documents;
      const fields = inferMongoCompletionFields(sampled ?? []);
      mongoCompletionFieldsCache.value[cacheKey] = fields;
      evictOldestCacheEntries(mongoCompletionFieldsCache.value, COMPLETION_CACHE_MAX);
      return fields;
    });
  }

  async function listMongoCompletionIndexes(connectionId: string, database: string, collection: string): Promise<MongoCompletionIndex[]> {
    if (!database || !collection) return [];
    const cacheKey = `${connectionId}:${database}:${collection}`;
    const cached = mongoCompletionIndexesCache.value[cacheKey];
    if (cached) return cached;
    return withCompletionInFlight(`${cacheKey}:mongo-indexes`, async () => {
      await ensureConnected(connectionId);
      const specs = (await api.mongoListIndexSpecs(connectionId, database, collection)) ?? [];
      const indexes = specs.map((spec) => ({
        name: spec.name,
        keyPattern: formatMongoIndexKeyPattern(spec.keys),
      }));
      mongoCompletionIndexesCache.value[cacheKey] = indexes;
      evictOldestCacheEntries(mongoCompletionIndexesCache.value, COMPLETION_CACHE_MAX);
      return indexes;
    });
  }

  // Map a Salesforce describe column to a SOQL completion field. The backend packs
  // relationshipName / referenceTo / label into ColumnInfo.extra (JSON) and active
  // picklist values into enum_values; parse defensively since extra may be absent.
  function soqlFieldFromColumnInfo(column: ColumnInfo): SoqlCompletionField {
    let extra: { relationshipName?: string; referenceTo?: string[]; label?: string } | null = null;
    if (column.extra) {
      try {
        extra = JSON.parse(column.extra);
      } catch {
        extra = null;
      }
    }
    return {
      name: column.name,
      type: column.data_type || undefined,
      label: extra?.label ?? column.comment ?? undefined,
      picklistValues: column.enum_values?.length ? column.enum_values : undefined,
      relationshipName: extra?.relationshipName ?? undefined,
      referenceTo: extra?.referenceTo?.length ? extra.referenceTo : undefined,
    };
  }

  async function listSoqlCompletionObjects(connectionId: string, database: string): Promise<SoqlCompletionObject[]> {
    // No `database` guard: the Salesforce backend ignores the database parameter
    // (the whole org is one synthesized database), and a restored query tab can
    // legitimately carry an empty database while the connection still works.
    const cacheKey = `${connectionId}:${database}`;
    const cached = soqlCompletionObjectsCache.value[cacheKey];
    if (cached) return cached;
    return withCompletionInFlight(`${cacheKey}:soql-objects`, async () => {
      await ensureConnected(connectionId);
      const tables = await api.listTables(connectionId, database, "");
      const labelByName = new Map(tables.map((t) => [t.name, t.comment ?? undefined]));
      const objects = sortSidebarNames(tables.map((t) => t.name)).map((name) => ({ name, label: labelByName.get(name) }));
      // Never cache an empty list: a transient failure would otherwise stick for the
      // whole session and silently degrade SOQL completion to keywords-only.
      if (objects.length > 0) {
        soqlCompletionObjectsCache.value[cacheKey] = objects;
        evictOldestCacheEntries(soqlCompletionObjectsCache.value, COMPLETION_CACHE_MAX);
      }
      return objects;
    });
  }

  async function listSoqlCompletionFields(connectionId: string, database: string, objectName: string): Promise<SoqlCompletionField[]> {
    if (!objectName) return [];
    const cacheKey = `${connectionId}:${database}:${objectName}`;
    const cached = soqlCompletionFieldsCache.value[cacheKey];
    if (cached) return cached;
    return withCompletionInFlight(`${cacheKey}:soql-fields`, async () => {
      await ensureConnected(connectionId);
      // Backed by the driver's in-memory describe cache, so repeated loads (e.g. one
      // per keystroke while traversing a relationship) do not re-hit the Salesforce API.
      const columns = await api.getColumns(connectionId, database, "", objectName);
      const fields = columns.map(soqlFieldFromColumnInfo);
      // Never cache an empty list: a transient describe failure would otherwise stick
      // and make field completion silently vanish for this object all session.
      if (fields.length > 0) {
        soqlCompletionFieldsCache.value[cacheKey] = fields;
        evictOldestCacheEntries(soqlCompletionFieldsCache.value, COMPLETION_CACHE_MAX);
      }
      return fields;
    });
  }

  /**
   * Identity behind a Salesforce connection (`GET /services/oauth2/userinfo` plus an
   * admin probe), resolved at most once per connection and cached for the session.
   * Deliberately failure-tolerant: the toolbar badge and the non-admin hint on the
   * DML confirmation are advisory, so a failed lookup returns null instead of
   * surfacing an error or blocking an edit.
   */
  async function loadSalesforceCurrentUser(connectionId: string): Promise<SalesforceCurrentUser | null> {
    if (!connectionId) return null;
    const cached = salesforceCurrentUserCache.value[connectionId];
    if (cached) return cached;
    try {
      return await withCompletionInFlight(`${connectionId}:salesforce-current-user`, async () => {
        await ensureConnected(connectionId);
        const user = await api.salesforceCurrentUser(connectionId);
        // Never cache an identity-less result: a partial failure would otherwise
        // stick for the session and keep the badge blank.
        if (user && (user.userId || user.username)) {
          salesforceCurrentUserCache.value[connectionId] = user;
          evictOldestCacheEntries(salesforceCurrentUserCache.value, COMPLETION_CACHE_MAX);
        }
        return user ?? null;
      });
    } catch (error) {
      console.debug("[salesforce] current user lookup failed", error);
      return null;
    }
  }

  /** Last known Salesforce identity for a connection, or null before it resolves. */
  function salesforceCurrentUser(connectionId: string): SalesforceCurrentUser | null {
    return salesforceCurrentUserCache.value[connectionId] ?? null;
  }

  function listCompletionTableMetadata(connectionId: string, database: string, schema: string, filter?: string, limit?: number, catalog?: string): Promise<TableInfo[]> {
    if (catalog) return api.listTables(connectionId, database, schema, filter, limit, undefined, undefined, catalog);
    return api.listTables(connectionId, database, schema, filter, limit);
  }

  function dorisCompletionTableListKey(connectionId: string, database: string, catalog?: string): string {
    return `${connectionId}:${database}:${JSON.stringify(catalog ?? "")}`;
  }

  async function listDorisCompletionTables(connectionId: string, database: string, filter: string, limit: number | undefined, catalog: string | undefined, options: CompletionTableOptions): Promise<SqlCompletionTable[]> {
    // Doris enumerates the whole database on the server even for a filtered
    // listTables call. Share that list across prefetch, tabs, and typed prefixes.
    const scopeKey = dorisCompletionTableListKey(connectionId, database, catalog);
    if (!dorisCompletionTableLists.has(scopeKey) && (options.allowConnection !== false || connectedIds.value.has(connectionId))) {
      const revision = completionCacheRevision(connectionId, database);
      await withCompletionInFlight(
        `${scopeKey}:doris-tables:${revision}`,
        async (track) => {
          if (options.allowConnection !== false) await ensureConnected(connectionId, { activate: options.activateConnection !== false });
          const querySchema = catalog ? "" : connectionDatabaseMetadataSchema(getConfig(connectionId), database);
          const tables = await track(listCompletionTableMetadata(connectionId, database, querySchema, undefined, undefined, catalog));
          if (revision === completionCacheRevision(connectionId, database)) {
            touchCompletionIndex(dorisCompletionTableLists, scopeKey, { tables: tableInfosToCompletionTables(tables, undefined, catalog) });
          }
        },
        { scope: completionLimiterScope(connectionId, database), kind: "tables" },
        options.onRemote,
      );
    }
    const complete = dorisCompletionTableLists.get(scopeKey);
    return complete ? rankCompletionTables(complete.tables, filter, limit ?? complete.tables.length) : lookupLocalCompletionTables(connectionId, database, filter, limit, undefined, catalog);
  }

  async function listCompletionTables(connectionId: string, database: string, filter = "", limit?: number, schema?: string, globalSearch = false, currentSchema?: string, catalog?: string, options: CompletionTableOptions = {}): Promise<SqlCompletionTable[]> {
    const trimmedFilter = filter.trim();
    const config = getConfig(connectionId);
    if (config?.db_type === "doris" || (config?.db_type === "mysql" && config.driver_profile?.toLowerCase() === "doris")) {
      return listDorisCompletionTables(connectionId, database, trimmedFilter, limit, catalog, options);
    }
    const normalizedFilter = trimmedFilter.toLowerCase();
    const preserveOracleIdentity = isOracleCompletionDatabase(effectiveDatabaseTypeForConnection(config));
    const oracleScope = preserveOracleIdentity && !globalSearch ? (options.oracleScope ?? { schema: schema?.toUpperCase() ?? currentSchema, includePublicSynonyms: !schema }) : undefined;
    if (!options.verifySchemaMetadata) {
      const covered = lookupCompleteCompletionTables(connectionId, database, trimmedFilter, limit, schema, globalSearch, catalog, oracleScope);
      if (covered !== undefined) return covered;
      if (relationalDirectoryPages.size > 0) {
        const directory = await waitForCompletionTableDirectory(connectionId, database, schema, globalSearch, catalog, oracleScope, options.onRemote);
        if (directory !== undefined) return rankCompletionTables(directory, trimmedFilter, limit ?? 200, schema, oracleScope, preserveOracleIdentity);
      }
    }
    const localTablesForScope = (mask: string, maximum = limit) => lookupLocalCompletionTables(connectionId, database, mask, maximum, schema, catalog, oracleScope);
    const scopeTables = (tables: SqlCompletionTable[]) => (oracleScope ? oracleCompletionTablesForScope(tables, oracleScope) : tables);
    const scopedTableMetadata = (tables: TableInfo[]) => (oracleScope?.schema && oracleScope.schema !== oracleScope.schema.toUpperCase() ? [] : tables);
    if (oracleScope && !oracleScope.schema) return localTablesForScope(trimmedFilter);
    // Remote queries (Dameng/Oracle) are case-sensitive, so the cache key must
    // preserve original casing — otherwise "TEST" and "test" collide and the
    // second lookup returns the first's stale results. Local lookups below stay
    // case-insensitive because tableMatchScore normalizes internally.
    const relaxedFilter = relaxedCompletionTableFilter(trimmedFilter);
    const cacheKey = `${connectionId}:${database}:${catalog ?? ""}:${trimmedFilter}:${limit ?? ""}:${schema ?? ""}:${globalSearch ? "global" : "scoped"}:${currentSchema ?? ""}:${options.verifySchemaMetadata ? "verified" : "indexed"}:${JSON.stringify(oracleScope)}:${options.requireComplete ? "complete" : "best-effort"}`;
    const cachedTables = completionTablesCache.value[cacheKey];
    if (cachedTables) {
      const localTables = localTablesForScope(trimmedFilter);
      if (localTables.length === 0) return scopeTables(cachedTables);
      const mergedTables = dedupeCompletionTables(scopeTables([...localTables, ...cachedTables]), preserveOracleIdentity);
      completionTablesCache.value[cacheKey] = limit ? mergedTables.slice(0, limit) : mergedTables;
      indexCompletionTables(connectionId, database, schema, completionTablesCache.value[cacheKey], catalog);
      return completionTablesCache.value[cacheKey];
    }
    const requestRevision = completionCacheRevision(connectionId, database);

    const result = await withCompletionInFlight(
      `${cacheKey}:tables:${requestRevision}`,
      async (track) => {
        const requestOptions = { ...options, onRemote: track };
        if (options.allowConnection === false) {
          if (!connectedIds.value.has(connectionId)) return localTablesForScope(trimmedFilter);
        } else {
          await ensureConnected(connectionId, { activate: options.activateConnection !== false });
        }

        if (isSchemaAwareDatabase(connectionId)) {
          if (normalizedFilter || limit) {
            let results: SqlCompletionTable[] = [];
            let assistantCompleted = false;
            try {
              results = await listCompletionAssistantTables(connectionId, database, trimmedFilter, limit, schema, globalSearch, currentSchema, requestRevision, "prefix", requestOptions);
              assistantCompleted = true;
              if (shouldWidenCompletionMatch(trimmedFilter, results.length, limit)) {
                try {
                  const widenedTables = await listCompletionAssistantTables(connectionId, database, trimmedFilter, limit, schema, globalSearch, currentSchema, requestRevision, "contains", requestOptions);
                  results = dedupeCompletionTables([...results, ...widenedTables], preserveOracleIdentity);
                } catch {
                  // Keep the prefix matches when the widened lookup is unavailable.
                }
              }
            } catch (error) {
              if (options.requireComplete) throw error;
              const fallbackSchema = schema?.trim() || (!globalSearch ? currentSchema?.trim() || objectListSchemaForConnection(config) || undefined : undefined);
              if (fallbackSchema) {
                try {
                  const tables = await track(listCompletionTableMetadata(connectionId, database, fallbackSchema, trimmedFilter, limit, catalog));
                  results = tableInfosToCompletionTables(scopedTableMetadata(tables), fallbackSchema, catalog);
                } catch (error) {
                  if (!oracleScope) throw error;
                  results = localTablesForScope(trimmedFilter);
                }
              } else {
                results = localTablesForScope(normalizedFilter);
              }
            }
            if (assistantCompleted && schema && options.verifySchemaMetadata) {
              try {
                const tables = await track(listCompletionTableMetadata(connectionId, database, schema, trimmedFilter, limit, catalog));
                results = dedupeCompletionTables([...tableInfosToCompletionTables(scopedTableMetadata(tables), schema, catalog), ...results], preserveOracleIdentity);
              } catch {
                // The completion index still provides a best-effort result when
                // authoritative metadata is temporarily unavailable.
              }
            }
            if (results.length === 0 && relaxedFilter) {
              if (globalSearch) {
                try {
                  results = await listCompletionAssistantTables(connectionId, database, relaxedFilter, expandedCompletionLimit(limit), schema, true, currentSchema, requestRevision, "prefix", requestOptions);
                } catch {
                  results = [];
                }
              } else if (schema) {
                try {
                  const tables = await track(listCompletionTableMetadata(connectionId, database, schema, relaxedFilter, expandedCompletionLimit(limit), catalog));
                  results = tableInfosToCompletionTables(scopedTableMetadata(tables), schema, catalog);
                } catch {
                  results = [];
                }
              } else {
                results = localTablesForScope(relaxedFilter, expandedCompletionLimit(limit));
              }
            }
            results = scopeTables(results);
            const limitedTables = limit ? dedupeCompletionTables(results, preserveOracleIdentity).slice(0, limit) : results;
            if (requestRevision !== completionCacheRevision(connectionId, database)) return undefined;
            completionTablesCache.value[cacheKey] = limitedTables;
            indexCompletionTables(connectionId, database, undefined, limitedTables, catalog);
            evictOldestCacheEntries(completionTablesCache.value, COMPLETION_CACHE_MAX);
            return completionTablesCache.value[cacheKey];
          }

          let scopedTables: SqlCompletionTable[];
          if (schema) {
            const tables = await track(listCompletionTableMetadata(connectionId, database, schema, undefined, undefined, catalog));
            scopedTables = tableInfosToCompletionTables(scopedTableMetadata(tables), schema, catalog);
          } else {
            scopedTables = localTablesForScope(normalizedFilter);
          }
          scopedTables = scopeTables(scopedTables);
          if (requestRevision !== completionCacheRevision(connectionId, database)) return undefined;
          completionTablesCache.value[cacheKey] = scopedTables;
          indexCompletionTables(connectionId, database, undefined, completionTablesCache.value[cacheKey], catalog);
          evictOldestCacheEntries(completionTablesCache.value, COMPLETION_CACHE_MAX);
          return completionTablesCache.value[cacheKey];
        }

        const querySchema = catalog ? "" : connectionDatabaseMetadataSchema(config, database);
        let tables = await track(listCompletionTableMetadata(connectionId, database, querySchema, trimmedFilter, limit, catalog));
        const supportsPrefixSearch = config?.db_type === "sqlite" || (config?.db_type === "mysql" && effectiveDatabaseTypeForConnection(config) === "mysql");
        let leadingMatches: SqlCompletionTable[] = [];
        if (supportsPrefixSearch && !catalog && normalizedFilter && limit && tables.length >= limit) {
          // The generic metadata page can fill up with substring, fuzzy, or
          // comment matches before reaching a table whose name starts with the prefix.
          try {
            const response = await completionAssistantSearch({ connection_id: connectionId, database, schema: querySchema || null, object_kinds: ["table", "view"], mask: trimmedFilter, max_results: limit, match_mode: "prefix" }, requestRevision, requestOptions);
            leadingMatches = completionAssistantTables(response.candidates)
              .filter((table) => table.name.toLowerCase().startsWith(normalizedFilter))
              .map((table) => ({ ...table, schema: undefined }));
          } catch {
            // Retain the broad results if prefix search is unavailable.
          }
        }
        if (tables.length === 0 && relaxedFilter) {
          tables = await track(listCompletionTableMetadata(connectionId, database, querySchema, relaxedFilter, expandedCompletionLimit(limit), catalog));
        }
        if (requestRevision !== completionCacheRevision(connectionId, database)) return undefined;
        const broadMatches = tableInfosToCompletionTables(tables, undefined, catalog);
        const matches = leadingMatches.length > 0 ? dedupeCompletionTables([...leadingMatches, ...broadMatches], preserveOracleIdentity) : broadMatches;
        completionTablesCache.value[cacheKey] = limit ? matches.slice(0, limit) : matches;
        indexCompletionTables(connectionId, database, schema, completionTablesCache.value[cacheKey], catalog);
        evictOldestCacheEntries(completionTablesCache.value, COMPLETION_CACHE_MAX);
        return completionTablesCache.value[cacheKey];
      },
      { scope: completionLimiterScope(connectionId, database), kind: "tables" },
      options.onRemote,
    );
    // Retry outside the limiter and the in-flight promise. A table-only
    // invalidation can change the revision while the listing is still queued.
    return result ?? listCompletionTables(connectionId, database, filter, limit, schema, globalSearch, currentSchema, catalog, options);
  }

  function relaxedCompletionTableFilter(filter: string): string | undefined {
    if (filter.length < 3) return undefined;
    return filter.slice(0, 2);
  }

  function expandedCompletionLimit(limit?: number): number | undefined {
    if (!limit) return limit;
    return Math.min(Math.max(limit * 3, limit), 1000);
  }

  function dedupeCompletionTables(tables: SqlCompletionTable[], preserveOracleIdentity: boolean): SqlCompletionTable[] {
    const indexByKey = new Map<string, number>();
    const deduped: SqlCompletionTable[] = [];
    for (const table of tables) {
      const key = preserveOracleIdentity ? oracleCompletionTableIdentity(table) : `${table.catalog ?? ""}.${table.schema ?? ""}.${table.name}`.toLowerCase();
      const existingIndex = indexByKey.get(key);
      if (existingIndex != null) {
        const existing = deduped[existingIndex];
        // Loaded tree metadata can distinguish materialized views even when an older completion endpoint only reports VIEW.
        const detail = existing.detail ?? table.detail;
        deduped[existingIndex] = {
          ...table,
          ...existing,
          ...(detail ? { detail } : {}),
          type: mergeSqlObjectNavigationType(existing.type, table.type),
        };
        continue;
      }
      indexByKey.set(key, deduped.length);
      deduped.push(table);
    }
    return deduped;
  }

  function normalizeCompletionIdentifier(name?: string | null): string {
    if (!name) return "";
    const trimmed = name.trim();
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("`") && trimmed.endsWith("`")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      return trimmed.slice(1, -1);
    }
    return trimmed.toLowerCase();
  }

  async function listCompletionObjects(
    connectionId: string,
    database: string,
    filter = "",
    limit?: number,
    schema?: string,
    parentName?: string,
    globalSearch = false,
    currentSchema?: string,
    objectKinds: CompletionAssistantObjectKind[] = ["routine"],
    caseSensitive = false,
    request: CompletionRequestOptions | CompletionRemoteObserver = {},
  ): Promise<SqlCompletionObject[]> {
    const options = typeof request === "function" ? { onRemote: request } : request;
    const normalizedFilter = filter.trim().toLowerCase();
    const cacheFilter = caseSensitive ? filter.trim() : normalizedFilter;
    const databaseType = getConfig(connectionId)?.db_type;
    const filteredRoutineAssistant = !!databaseType && FILTERED_ROUTINE_COMPLETION_DATABASES.has(databaseType) && (!!normalizedFilter || typeof limit === "number" || !!parentName || globalSearch);
    const cacheScope =
      databaseType === "oceanbase-oracle" && filteredRoutineAssistant
        ? `${connectionId}:${database}:${JSON.stringify([schema, parentName, cacheFilter, limit, globalSearch, currentSchema, [...objectKinds].sort(), caseSensitive])}`
        : filteredRoutineAssistant
          ? `${connectionId}:${database}:${schema ?? ""}:${parentName ?? ""}:${cacheFilter}:${limit ?? ""}:${globalSearch ? "global" : "scoped"}:${currentSchema ?? ""}:${[...objectKinds].sort().join(",")}:${caseSensitive ? "case-sensitive" : "case-insensitive"}`
          : `${connectionId}:${database}:${schema ?? ""}`;
    const cacheKey = options.requireComplete ? `${cacheScope}:complete` : cacheScope;
    if (!completionObjectsCache.value[cacheKey]) {
      const requestRevision = completionCacheRevision(connectionId, database);
      await withCompletionInFlight(
        `${cacheKey}:objects:${requestRevision}`,
        async (track) => {
          await ensureConnected(connectionId);
          const listUnfiltered = () =>
            isSchemaAwareDatabase(connectionId) ? listSchemaAwareCompletionObjects(connectionId, database, schema, track, options.requireComplete) : track(api.listCompletionObjects(connectionId, database, connectionDatabaseMetadataSchema(getConfig(connectionId), database, schema)));
          let loadedObjects: SqlCompletionObject[];
          if (filteredRoutineAssistant) {
            try {
              let assistantObjects = await listCompletionAssistantObjects(connectionId, database, filter, limit, schema, parentName, globalSearch, currentSchema, objectKinds, caseSensitive, "prefix", requestRevision, options, track);
              if (shouldWidenCompletionMatch(filter, assistantObjects.length, limit)) {
                try {
                  const widenedObjects = await listCompletionAssistantObjects(connectionId, database, filter, limit, schema, parentName, globalSearch, currentSchema, objectKinds, caseSensitive, "contains", requestRevision, options, track);
                  assistantObjects = [...assistantObjects, ...widenedObjects];
                } catch {
                  // Keep the prefix matches when the widened lookup is unavailable.
                }
              }
              loadedObjects = dedupeCompletionObjects(assistantObjects);
            } catch (error) {
              if (requestRevision !== completionCacheRevision(connectionId, database)) return;
              if (databaseType === "oceanbase-oracle" && parentName) throw error;
              if (databaseType === "oceanbase-oracle" && !/does not support filtered routine completion|unknown method|method not found|not supported/i.test(String(error))) throw error;
              if (objectKinds.length === 1 && objectKinds[0] === "sequence") {
                const objects = await listUnfiltered();
                loadedObjects = dedupeCompletionObjects(objects.map(toSqlCompletionObject).filter((object): object is SqlCompletionObject => object?.type === "sequence"));
              } else {
                const objects = await listUnfiltered();
                loadedObjects = dedupeCompletionObjects(objects.map(toSqlCompletionObject).filter((object): object is SqlCompletionObject => object != null));
              }
            }
          } else {
            const objects = await listUnfiltered();
            loadedObjects = dedupeCompletionObjects(objects.map(toSqlCompletionObject).filter((object): object is SqlCompletionObject => object != null));
          }
          if (requestRevision !== completionCacheRevision(connectionId, database)) return;
          completionObjectsCache.value[cacheKey] = loadedObjects;
          indexCompletionObjects(connectionId, database, schema, loadedObjects);
          evictOldestCacheEntries(completionObjectsCache.value, COMPLETION_CACHE_MAX);
        },
        { scope: completionLimiterScope(connectionId, database), kind: "objects" },
        options.onRemote,
      );
    }

    const objects = completionObjectsCache.value[cacheKey] ?? [];
    const filtered = objects.filter((object) => {
      if (databaseType === "oceanbase-oracle") {
        if (object.type === "sequence") {
          if (!objectKinds.includes("sequence")) return false;
        } else if (object.type !== "procedure" && object.type !== "function") return false;
        else if (!objectKinds.includes("routine") && !objectKinds.includes(object.type)) return false;
        if (schema && !globalSearch && (!object.schema || normalizeCompletionIdentifier(object.schema) !== normalizeCompletionIdentifier(schema))) return false;
        if (parentName && (!object.parentName || normalizeCompletionIdentifier(object.parentName) !== normalizeCompletionIdentifier(parentName))) return false;
        if (caseSensitive) return object.name.includes(filter.trim());
      }
      return !normalizedFilter || fuzzyCompletionObjectMatch(object, normalizedFilter);
    });
    return typeof limit === "number" ? filtered.slice(0, limit) : filtered;
  }

  async function listSchemaAwareCompletionObjects(connectionId: string, database: string, schema: string | undefined, track: TrackCompletionRequest, requireComplete = false): Promise<ObjectInfo[]> {
    const schemas = schema ? [schema] : await listCompletionSchemas(connectionId, database, track);
    const batchSize = COMPLETION_METADATA_CONCURRENCY;
    const results: ObjectInfo[] = [];
    for (let i = 0; i < schemas.length; i += batchSize) {
      const batch = schemas.slice(i, i + batchSize);
      const groups = await Promise.all(
        batch.map(async (s) => {
          try {
            return await track(api.listCompletionObjects(connectionId, database, s));
          } catch (error) {
            if (requireComplete) throw error;
            return [] as ObjectInfo[];
          }
        }),
      );
      for (const group of groups) results.push(...group);
    }
    return results;
  }

  function toSqlCompletionObject(object: ObjectInfo): SqlCompletionObject | null {
    const objectType = object.object_type.toUpperCase();
    const type = objectType.includes("PROCEDURE") ? "procedure" : objectType.includes("FUNCTION") ? "function" : objectType.includes("TRIGGER") ? "trigger" : objectType.includes("PACKAGE") ? "package" : objectType.includes("SEQUENCE") ? "sequence" : null;
    if (!type) return null;
    return {
      name: object.name,
      schema: object.schema ?? undefined,
      type,
      parentSchema: object.parent_schema ?? undefined,
      parentName: object.parent_name ?? undefined,
      signature: object.signature ?? undefined,
      comment: object.comment ?? null,
    };
  }

  function fuzzyCompletionObjectMatch(object: SqlCompletionObject, filter: string): boolean {
    return fuzzyTextMatch(object.name, filter) || (!!object.schema && fuzzyTextMatch(object.schema, filter)) || (!!object.parentName && fuzzyTextMatch(object.parentName, filter)) || (!!object.parentSchema && fuzzyTextMatch(`${object.parentSchema}.${object.parentName ?? ""}`, filter));
  }

  function fuzzyTextMatch(value: string, filter: string): boolean {
    if (!filter) return true;
    const text = value.toLowerCase();
    if (text.includes(filter)) return true;
    // Pinyin initials, e.g. "zzj" or "zj" matches 总租金.
    if (/^[a-z0-9]+$/.test(filter) && containsHan(text)) {
      const pinyinInitials = pinyinFirstLetters(text);
      if (pinyinInitials.startsWith(filter) || orderedSubsequenceSpan(pinyinInitials, filter)) return true;
    }
    let index = 0;
    for (const ch of filter) {
      index = text.indexOf(ch, index);
      if (index < 0) return false;
      index++;
    }
    return true;
  }

  function dedupeCompletionObjects(objects: SqlCompletionObject[]): SqlCompletionObject[] {
    const seen = new Set<string>();
    const deduped: SqlCompletionObject[] = [];
    for (const object of objects) {
      const key = JSON.stringify([object.type, object.schema, object.name, object.parentName, object.routineId ?? object.signature?.trim()]);
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(object);
    }
    return deduped;
  }

  function damengCompletionColumnIdentifiers(config: ConnectionConfig | undefined, table: string, schema?: string, context?: { tableQuoted?: boolean; schemaQuoted?: boolean }) {
    const loginSchema = config?.username?.trim() || undefined;
    // Parser-sourced identifiers carry quote flags; metadata and selection names
    // already have the exact spelling that must be sent to the driver.
    let owner = schema?.trim();
    if (!owner) owner = context?.tableQuoted === undefined ? loginSchema : loginSchema?.toUpperCase();
    else if (context?.schemaQuoted === false) owner = owner.toUpperCase();
    return { table: context?.tableQuoted === false ? table.toUpperCase() : table, schema: owner };
  }

  // Concurrent callers await one raw load. Reuse its projection too without
  // retaining any raw entries after eviction or a metadata refresh.
  const projectedColumns = new WeakMap<ColumnInfo[], { table: string; schema?: string; columns: SqlCompletionColumn[] }>();
  const projectedForeignKeys = new WeakMap<ForeignKeyInfo[], SqlCompletionForeignKey[]>();

  async function listCompletionColumns(
    connectionId: string,
    database: string,
    table: string,
    schema?: string,
    context?: { clientSessionId?: string; version?: number; tableQuoted?: boolean; schemaQuoted?: boolean; currentSchema?: string },
    catalog?: string,
    options: CompletionRequestOptions = {},
  ): Promise<SqlCompletionColumn[]> {
    if (options.activateConnection === false && !connectedIds.value.has(connectionId)) {
      if (options.requireComplete) throw new Error("Connection closed while loading columns");
      return [];
    }
    const config = getConfig(connectionId);
    // Use the effective database type (e.g. a JDBC connection whose URL is
    // `jdbc:oracle:...` resolves to "oracle") rather than the raw db_type.
    // Otherwise a JDBC-Oracle connection with no schema selected falls
    // through neither the Oracle current-schema completion path nor the
    // schema-required early return below finds a schema, and every star
    // expansion silently returns no columns.
    const effectiveDbType = effectiveDatabaseTypeForConnection(config);
    const damengIdentifiers = effectiveDbType === "dameng" ? damengCompletionColumnIdentifiers(config, table, schema, context) : undefined;
    const oracleIdentifier = effectiveDbType === "oracle" || effectiveDbType === "oceanbase-oracle";
    const uppercaseUnquotedIdentifier = oracleIdentifier || effectiveDbType === "saphana";
    const completionTable = damengIdentifiers?.table ?? (uppercaseUnquotedIdentifier && context?.tableQuoted === false ? table.toUpperCase() : table);
    const normalizedSchema = schema?.trim();
    // DB2 defaults CURRENT SCHEMA to the session's authorization ID.
    const loginSchema = effectiveDbType === "db2" ? config?.username?.trim() || undefined : undefined;
    const rawCompletionSchema = effectiveDbType === "spanner" ? normalizedSchema : normalizedSchema || loginSchema;
    const completionSchema = damengIdentifiers ? damengIdentifiers.schema : uppercaseUnquotedIdentifier && rawCompletionSchema && context?.schemaQuoted === false ? rawCompletionSchema.toUpperCase() : rawCompletionSchema;
    const usesCurrentSchema = usesOracleCurrentSchemaCompletion(effectiveDbType, completionSchema);
    const hasCompletionSchema = completionSchema != null && (completionSchema !== "" || effectiveDbType === "spanner");
    if (isSchemaAwareDatabase(connectionId) && !connectionUsesDatabaseObjectTreeMode(config) && !hasCompletionSchema && !usesCurrentSchema) {
      if (options.requireComplete) throw new Error("A schema is required to load columns");
      return [];
    }
    const sessionCacheScope = usesCurrentSchema && context?.clientSessionId ? `:${context.clientSessionId}:${context.version ?? 0}` : "";
    const currentSchema = effectiveDbType === "oceanbase-oracle" && usesCurrentSchema ? context?.currentSchema : undefined;
    const contextCacheScope = currentSchema ? `:current=${JSON.stringify(currentSchema)}` : "";
    const cacheKey = `${completionColumnsKey(connectionId, database, completionTable, completionSchema, catalog, context)}${sessionCacheScope}${contextCacheScope}${options.requireComplete ? ":complete" : ""}`;
    if (!completionColumnsCache.value[cacheKey]) {
      const requestRevision = completionCacheRevision(connectionId, database);
      const outcome = await withCompletionInFlight<"cached" | "empty" | "stale" | "skipped">(
        `${cacheKey}:columns`,
        async (track) => {
          if (options.activateConnection === false && !connectedIds.value.has(connectionId)) return "skipped";
          if (options.activateConnection !== false) await ensureConnected(connectionId);
          // The completion assistant limits wide tables to 500 candidates.
          if (!options.requireComplete && !usesCurrentSchema && !catalog) {
            try {
              const assistantColumns = await listCompletionAssistantColumns(connectionId, database, completionTable, completionSchema, context, requestRevision, { ...options, onRemote: track });
              if (assistantColumns.length > 0) {
                const columns = assistantColumns.map((column) => ({
                  name: column.name,
                  data_type: column.dataType ?? "",
                  is_nullable: column.isNullable ?? true,
                  column_default: null,
                  is_primary_key: false,
                  extra: null,
                  comment: column.comment ?? null,
                  numeric_precision: null,
                  numeric_scale: null,
                  character_maximum_length: null,
                }));
                if (requestRevision !== completionCacheRevision(connectionId, database)) return "stale";
                completionColumnsCache.value[cacheKey] = columns;
                evictOldestCacheEntries(completionColumnsCache.value, COMPLETION_CACHE_MAX);
                return "cached";
              }
            } catch {
              // Fall back to the existing metadata path below.
            }
          }
          const querySchema = usesCurrentSchema ? "" : metadataQuerySchema(connectionId, database, completionSchema);
          const columns = await track(
            currentSchema ? api.getColumns(connectionId, database, querySchema, completionTable, catalog, context?.clientSessionId, currentSchema) : api.getColumns(connectionId, database, querySchema, completionTable, catalog, usesCurrentSchema ? context?.clientSessionId : undefined),
          );
          if (requestRevision !== completionCacheRevision(connectionId, database)) return "stale";
          if (columns.length === 0) return "empty";
          completionColumnsCache.value[cacheKey] = columns;
          evictOldestCacheEntries(completionColumnsCache.value, COMPLETION_CACHE_MAX);
          return "cached";
        },
        { scope: completionLimiterScope(connectionId, database), kind: "columns" },
        options.onRemote,
      );
      if (!completionColumnsCache.value[cacheKey]) {
        if (outcome === "stale" && options.activateConnection !== false) {
          return listCompletionColumns(connectionId, database, table, schema, context, catalog, options);
        }
        if (options.requireComplete) throw new Error("Connection metadata changed while loading columns");
        return [];
      }
    }

    const raw = completionColumnsCache.value[cacheKey];
    const projection = projectedColumns.get(raw);
    if (projection && projection.table === completionTable && projection.schema === completionSchema) {
      if (!usesCurrentSchema) indexCompletionColumns(connectionId, database, completionTable, completionSchema, projection.columns, catalog, context);
      return projection.columns;
    }
    const columns = raw.map((column) => ({
      name: column.name,
      table: completionTable,
      schema: completionSchema,
      dataType: column.data_type,
      isNullable: column.is_nullable,
      comment: column.comment,
    }));
    projectedColumns.set(raw, { table: completionTable, schema: completionSchema, columns });
    if (!usesCurrentSchema) indexCompletionColumns(connectionId, database, completionTable, completionSchema, columns, catalog, context);
    return columns;
  }

  async function listCompletionForeignKeys(connectionId: string, database: string, table: string, schema?: string, catalog?: string): Promise<SqlCompletionForeignKey[]> {
    if (isSchemaAwareDatabase(connectionId) && !connectionUsesDatabaseObjectTreeMode(getConfig(connectionId)) && !schema) {
      return [];
    }
    const metadataCapabilities = getTableMetadataCapabilities(effectiveDatabaseTypeForConnection(getConfig(connectionId)));
    if (!metadataCapabilities.foreignKeys) return [];

    const cacheKey = completionForeignKeysKey(connectionId, database, table, schema, catalog);
    if (!completionForeignKeysCache.value[cacheKey]) {
      const requestRevision = completionCacheRevision(connectionId, database);
      await withCompletionInFlight(
        `${cacheKey}:${requestRevision}`,
        async () => {
          await ensureConnected(connectionId);
          const querySchema = metadataQuerySchema(connectionId, database, schema);
          const foreignKeys = await api.listForeignKeys(connectionId, database, querySchema, table, catalog);
          if (requestRevision !== completionCacheRevision(connectionId, database)) return;
          completionForeignKeysCache.value[cacheKey] = foreignKeys;
          evictOldestCacheEntries(completionForeignKeysCache.value, COMPLETION_CACHE_MAX);
        },
        { scope: completionLimiterScope(connectionId, database), kind: "foreignKeys" },
      );
    }
    if (!completionForeignKeysCache.value[cacheKey]) return listCompletionForeignKeys(connectionId, database, table, schema, catalog);

    const raw = completionForeignKeysCache.value[cacheKey];
    const previous = projectedForeignKeys.get(raw);
    const foreignKeys = previous ?? sqlCompletionForeignKeys(raw);
    if (!previous) projectedForeignKeys.set(raw, foreignKeys);
    indexCompletionForeignKeys(connectionId, database, table, schema, foreignKeys, catalog);
    return foreignKeys;
  }

  function refreshCompletionTables(connectionId: string, database: string, filter = "", limit?: number, schema?: string, globalSearch = false, currentSchema?: string, catalog?: string, options?: CompletionTableOptions): Promise<SqlCompletionTable[]> {
    return listCompletionTables(connectionId, database, filter, limit, schema, globalSearch, currentSchema, catalog, options);
  }

  function refreshCompletionObjects(connectionId: string, database: string, filter = "", limit?: number, schema?: string, parentName?: string, globalSearch = false, currentSchema?: string): Promise<SqlCompletionObject[]> {
    return listCompletionObjects(connectionId, database, filter, limit, schema, parentName, globalSearch, currentSchema);
  }

  function refreshCompletionSchemas(connectionId: string, database: string, onRemote?: CompletionRemoteObserver): Promise<string[]> {
    return listCompletionSchemas(connectionId, database, onRemote);
  }

  function refreshCompletionDatabases(connectionId: string, onRemote?: CompletionRemoteObserver): Promise<string[]> {
    return listCompletionDatabases(connectionId, onRemote);
  }

  function refreshCompletionColumns(
    connectionId: string,
    database: string,
    table: string,
    schema?: string,
    context?: { clientSessionId?: string; version?: number; tableQuoted?: boolean; schemaQuoted?: boolean; currentSchema?: string },
    catalog?: string,
    onRemote?: CompletionRemoteObserver,
  ): Promise<SqlCompletionColumn[]> {
    return listCompletionColumns(connectionId, database, table, schema, context, catalog, { onRemote });
  }

  function refreshCompletionForeignKeys(connectionId: string, database: string, table: string, schema?: string, catalog?: string): Promise<SqlCompletionForeignKey[]> {
    return listCompletionForeignKeys(connectionId, database, table, schema, catalog);
  }

  function findNode(nodes: TreeNode[], id: string, matches?: (node: TreeNode) => boolean): TreeNode | null {
    for (const node of nodes) {
      if (node.id === id && (!matches || matches(node))) return node;
      if (node.children) {
        const found = findNode(node.children, id, matches);
        if (found) return found;
      }
    }
    return null;
  }

  /** 查连接根节点：沿 connection-group 层级下钻但不穿透连接的整棵子树
   * （原通用 DFS 找第 N 个连接前要完整遍历前 N-1 个连接的数千个表/列节点）。
   * 不能用"同层优先"版 findNode 代替通用 DFS——节点 id 并非全树唯一
   * （如数据库 "a:b" 与数据库 "a" 下 schema "b" 同为 connectionId:a:b，
   * 见 pinnedItems 对 colliding node IDs 的处理），改变遍历顺序会让深层
   * 调用选中错误节点；连接根节点的 id 就是 connectionId，且只出现在
   * 顶层或连接组内，无歧义。 */
  function findConnectionNode(connectionId: string, nodes: TreeNode[] = treeNodes.value): TreeNode | null {
    for (const node of nodes) {
      if (node.id === connectionId && node.type !== "connection-group") return node;
      if (node.type === "connection-group" && node.children) {
        const found = findConnectionNode(connectionId, node.children);
        if (found) return found;
      }
    }
    return null;
  }

  async function persistConnections(configsToSave: ConnectionConfig[], removedIds: string[] = []) {
    const configs = configsToSave
      .filter((connection) => connection.one_time !== true)
      .map((connection) => {
        const { jdbc_dialect: _jdbcDialect, postgres_schema_rename_proof: _postgresSchemaRenameProof, ...persistedConfig } = connection;
        return persistedConfig;
      });
    if (!configs.length && !removedIds.length) return;
    if (removedIds.length) {
      await api.saveConnections(configs, removedIds);
      return;
    }
    await api.saveConnections(configs);
  }

  function sameIds(left: string[], right: string[]) {
    return left.length === right.length && left.every((id, index) => id === right[index]);
  }

  type TimeoutInheritIdLists = {
    connectIds: string[];
    queryIds: string[];
    writeIds: string[];
    idleDisconnectIds: string[];
    keepaliveIds: string[];
  };

  function currentTimeoutInheritIdLists(): TimeoutInheritIdLists {
    return {
      connectIds: [...settingsStore.editorSettings.connectTimeoutInheritConnectionIds],
      queryIds: [...settingsStore.editorSettings.queryTimeoutInheritConnectionIds],
      writeIds: [...settingsStore.editorSettings.writeTimeoutInheritConnectionIds],
      idleDisconnectIds: [...settingsStore.editorSettings.idleDisconnectInheritConnectionIds],
      keepaliveIds: [...settingsStore.editorSettings.keepaliveIntervalInheritConnectionIds],
    };
  }

  function timeoutInheritIdListsEqual(left: TimeoutInheritIdLists, right: TimeoutInheritIdLists) {
    return sameIds(left.connectIds, right.connectIds) && sameIds(left.queryIds, right.queryIds) && sameIds(left.writeIds, right.writeIds) && sameIds(left.idleDisconnectIds, right.idleDisconnectIds) && sameIds(left.keepaliveIds, right.keepaliveIds);
  }

  async function persistTimeoutInheritanceIds(ids: TimeoutInheritIdLists) {
    if (timeoutInheritIdListsEqual(ids, currentTimeoutInheritIdLists())) return;
    await settingsStore.updateEditorSettingsAndPersist({
      connectTimeoutInheritConnectionIds: ids.connectIds,
      queryTimeoutInheritConnectionIds: ids.queryIds,
      writeTimeoutInheritConnectionIds: ids.writeIds,
      idleDisconnectInheritConnectionIds: ids.idleDisconnectIds,
      keepaliveIntervalInheritConnectionIds: ids.keepaliveIds,
    });
  }

  async function persistTimeoutInheritance(connectionId: string, flags: { connect: boolean; query: boolean; write: boolean; idleDisconnect: boolean; keepalive: boolean }) {
    const connectIds = new Set(settingsStore.editorSettings.connectTimeoutInheritConnectionIds);
    const queryIds = new Set(settingsStore.editorSettings.queryTimeoutInheritConnectionIds);
    const writeIds = new Set(settingsStore.editorSettings.writeTimeoutInheritConnectionIds);
    const idleDisconnectIds = new Set(settingsStore.editorSettings.idleDisconnectInheritConnectionIds);
    const keepaliveIds = new Set(settingsStore.editorSettings.keepaliveIntervalInheritConnectionIds);
    if (flags.connect) connectIds.add(connectionId);
    else connectIds.delete(connectionId);
    if (flags.query) queryIds.add(connectionId);
    else queryIds.delete(connectionId);
    if (flags.write) writeIds.add(connectionId);
    else writeIds.delete(connectionId);
    if (flags.idleDisconnect) idleDisconnectIds.add(connectionId);
    else idleDisconnectIds.delete(connectionId);
    if (flags.keepalive) keepaliveIds.add(connectionId);
    else keepaliveIds.delete(connectionId);
    await persistTimeoutInheritanceIds({
      connectIds: [...connectIds],
      queryIds: [...queryIds],
      writeIds: [...writeIds],
      idleDisconnectIds: [...idleDisconnectIds],
      keepaliveIds: [...keepaliveIds],
    });
  }

  function syncTimeoutInheritanceBackup(source: ConnectionConfig[] = connections.value) {
    const connectSnapshots: Record<string, number> = {};
    const querySnapshots: Record<string, number> = {};
    for (const connection of source) {
      if (connection.connect_timeout_inherit === true) connectSnapshots[connection.id] = connection.connect_timeout_secs || settingsStore.editorSettings.globalConnectTimeoutSecs;
      if (connection.query_timeout_inherit === true) querySnapshots[connection.id] = connection.query_timeout_secs ?? settingsStore.editorSettings.globalQueryTimeoutSecs;
    }
    saveTimeoutInheritanceBackup({
      version: 1,
      globalConnectTimeoutSecs: settingsStore.editorSettings.globalConnectTimeoutSecs,
      globalQueryTimeoutSecs: settingsStore.editorSettings.globalQueryTimeoutSecs,
      connectSnapshots,
      querySnapshots,
    });
  }

  // Applies the deletion while the connection rows are being persisted, because a
  // sidebar edit that lands in between must not be overwritten by a snapshot this
  // call captured before its awaits.
  async function persistConnectionDeletion(nextConnections: ConnectionConfig[], applyLayout: (layout: SidebarLayout) => SidebarLayout): Promise<SidebarLayout> {
    const previousConnections = connections.value;
    const previousLayout = sidebarLayout.value;
    const previousTimeoutInheritIds = currentTimeoutInheritIdLists();
    const nextTimeoutInheritIds: TimeoutInheritIdLists = {
      connectIds: previousTimeoutInheritIds.connectIds.filter((id) => nextConnections.some((connection) => connection.id === id)),
      queryIds: previousTimeoutInheritIds.queryIds.filter((id) => nextConnections.some((connection) => connection.id === id)),
      writeIds: previousTimeoutInheritIds.writeIds.filter((id) => nextConnections.some((connection) => connection.id === id)),
      idleDisconnectIds: previousTimeoutInheritIds.idleDisconnectIds.filter((id) => nextConnections.some((connection) => connection.id === id)),
      keepaliveIds: previousTimeoutInheritIds.keepaliveIds.filter((id) => nextConnections.some((connection) => connection.id === id)),
    };
    const connectionsChanged = nextConnections.length !== previousConnections.length || nextConnections.some((connection, index) => connection !== previousConnections[index]);
    // Deletion is explicit: the backend upserts whatever the save carries, so the
    // ids this client dropped from its list have to be named in the request.
    const nextConnectionIds = new Set(nextConnections.map((connection) => connection.id));
    const removedConnectionIds = previousConnections.filter((connection) => !nextConnectionIds.has(connection.id)).map((connection) => connection.id);
    const timeoutSettingsChanged = !timeoutInheritIdListsEqual(nextTimeoutInheritIds, previousTimeoutInheritIds);
    let appliedLayout = previousLayout;
    let connectionsPersisted = false;
    let timeoutSettingsPersisted = false;
    let layoutSaveResult: Promise<{ error?: unknown }> | null = null;
    let targetLayout = previousLayout;
    const editedPlacements = new Set<string>();
    sidebarLayoutDeletionEdits.add(editedPlacements);
    try {
      // Drop the members from the live layout first: a debounced snapshot taken
      // while the connection writes below are in flight would otherwise still
      // contain them and put the deleted rows back on disk.
      targetLayout = applyLayout(sidebarLayout.value);
      if (targetLayout !== sidebarLayout.value) {
        sidebarLayout.value = targetLayout;
        sidebarLayoutRevision += 1;
        rebuildTreeNodes();
        // Attach a rejection handler immediately: configuration writes below
        // may still be pending when this save exhausts its retries.
        layoutSaveResult = queueSidebarLayoutSave(targetLayout).promise.then(
          () => ({}),
          (error: unknown) => ({ error }),
        );
      }
      if (connectionsChanged) {
        await persistConnections([], removedConnectionIds);
        connectionsPersisted = true;
      }
      if (timeoutSettingsChanged) {
        await persistTimeoutInheritanceIds(nextTimeoutInheritIds);
        timeoutSettingsPersisted = true;
      }
      if (layoutSaveResult) {
        const result = await layoutSaveResult;
        if ("error" in result) throw result.error;
        appliedLayout = targetLayout;
      }
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      // Drain this operation's retries before issuing recovery. Otherwise a
      // delayed deletion attempt could commit after the restored snapshot.
      await layoutSaveResult;
      if (layoutSaveResult) {
        sidebarLayout.value = restoreSidebarLayoutDeletion(previousLayout, targetLayout, sidebarLayout.value, editedPlacements);
        sidebarLayoutRevision += 1;
        rebuildTreeNodes();
        if (layoutPersistTimer) clearTimeout(layoutPersistTimer);
        layoutPersistTimer = null;
        try {
          await queueSidebarLayoutSave(sidebarLayout.value).promise;
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (timeoutSettingsPersisted) {
        try {
          await persistTimeoutInheritanceIds(previousTimeoutInheritIds);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (connectionsPersisted) {
        try {
          await persistConnections(previousConnections.filter((connection) => removedConnectionIds.includes(connection.id)));
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length) {
        const details = rollbackErrors.map((rollbackError) => (rollbackError instanceof Error ? rollbackError.message : String(rollbackError))).join("; ");
        const recoveryError = new Error(`Connection deletion failed and recovery was incomplete: ${details}`);
        (recoveryError as Error & { cause?: unknown }).cause = error;
        throw recoveryError;
      }
      throw error;
    } finally {
      sidebarLayoutDeletionEdits.delete(editedPlacements);
    }
    return appliedLayout;
  }

  async function applyGlobalTimeouts({ connectTimeoutSecs, queryTimeoutSecs, writeTimeoutSecs, idleDisconnectSecs, keepaliveIntervalSecs }: { connectTimeoutSecs?: number; queryTimeoutSecs?: number; writeTimeoutSecs?: number; idleDisconnectSecs?: number; keepaliveIntervalSecs?: number }) {
    const policies = [
      ["connect_timeout_secs", "connect_timeout_inherit", connectTimeoutSecs],
      ["query_timeout_secs", "query_timeout_inherit", queryTimeoutSecs],
      ["write_timeout_secs", "write_timeout_inherit", writeTimeoutSecs],
      ["idle_disconnect_secs", "idle_disconnect_inherit", idleDisconnectSecs],
      ["keepalive_interval_secs", "keepalive_interval_inherit", keepaliveIntervalSecs],
    ] as const;
    const connectionIds = connections.value.filter((connection) => policies.some(([, inherit, value]) => value !== undefined && connection[inherit] === true)).map((connection) => connection.id);
    await runConnectionConfigWrites(connectionIds, async () => {
      const affectedIds = new Set(connectionIds);
      const updates = new Map<string, Partial<Pick<ConnectionConfig, (typeof policies)[number][0]>>>();
      const changed = connections.value.flatMap((connection) => {
        if (!affectedIds.has(connection.id)) return [];
        const update: Partial<Pick<ConnectionConfig, (typeof policies)[number][0]>> = {};
        for (const [field, inherit, value] of policies) {
          if (value !== undefined && connection[inherit] === true && connection[field] !== value) update[field] = value;
        }
        if (!Object.keys(update).length) return [];
        updates.set(connection.id, update);
        return [{ ...connection, ...update }];
      });
      if (changed.length) {
        await persistConnections(changed);
        connections.value = connections.value.map((connection) => (updates.has(connection.id) ? { ...connection, ...updates.get(connection.id) } : connection));
      }
      syncTimeoutInheritanceBackup();
    });
  }

  async function migrateTimeoutInheritance(saved: ConnectionConfig[]) {
    const migrationVersion = settingsStore.editorSettings.timeoutInheritanceMigrationVersion;
    const backup = loadTimeoutInheritanceBackup();
    const connectIdsBefore = new Set(settingsStore.editorSettings.connectTimeoutInheritConnectionIds);
    const queryIdsBefore = new Set(settingsStore.editorSettings.queryTimeoutInheritConnectionIds);
    // Recover the global timeout from the localStorage backup only when the
    // settings blob on disk never carried one — the downgrade case, where an
    // older build predated the setting. When the user's persisted value exists it
    // is authoritative and must win over a backup that can lag behind it (the
    // upgrade case, where a stale backup otherwise reset a saved timeout).
    const recoverGlobalConnectFromBackup = migrationVersion < 2 && !!backup && !settingsStore.hasPersistedGlobalTimeout("connect");
    const recoverGlobalQueryFromBackup = migrationVersion < 2 && !!backup && !settingsStore.hasPersistedGlobalTimeout("query");
    const globalConnectTimeoutSecs = recoverGlobalConnectFromBackup ? backup!.globalConnectTimeoutSecs : settingsStore.editorSettings.globalConnectTimeoutSecs;
    const globalQueryTimeoutSecs = recoverGlobalQueryFromBackup ? backup!.globalQueryTimeoutSecs : settingsStore.editorSettings.globalQueryTimeoutSecs;

    const resolveInheritance = (connection: ConnectionConfig, scope: "connect" | "query") => {
      const explicit = scope === "connect" ? connection.connect_timeout_inherit : connection.query_timeout_inherit;
      if (explicit === true || explicit === false) return explicit;
      const ids = scope === "connect" ? connectIdsBefore : queryIdsBefore;
      const snapshots = scope === "connect" ? backup?.connectSnapshots : backup?.querySnapshots;
      const value = Number(scope === "connect" ? (connection.connect_timeout_secs ?? 10) : (connection.query_timeout_secs ?? 30));
      const snapshot = snapshots?.[connection.id];
      if (snapshot !== undefined && (ids.has(connection.id) || migrationVersion < 2)) return value === snapshot;
      if (ids.has(connection.id)) return true;
      if (scope === "connect" && migrationVersion < 2) return value === 10;
      if (scope === "query" && migrationVersion < 1) return value === 30;
      return false;
    };

    const connectIds = saved.filter((connection) => resolveInheritance(connection, "connect")).map((connection) => connection.id);
    const queryIds = saved.filter((connection) => resolveInheritance(connection, "query")).map((connection) => connection.id);
    const resolveSimpleInheritance = (explicit: boolean | undefined, ids: Set<string>, connectionId: string) => {
      if (explicit === true || explicit === false) return explicit;
      return ids.has(connectionId);
    };
    const writeIdsBefore = new Set(settingsStore.editorSettings.writeTimeoutInheritConnectionIds);
    const idleDisconnectIdsBefore = new Set(settingsStore.editorSettings.idleDisconnectInheritConnectionIds);
    const keepaliveIdsBefore = new Set(settingsStore.editorSettings.keepaliveIntervalInheritConnectionIds);
    const writeIds = saved.filter((connection) => resolveSimpleInheritance(connection.write_timeout_inherit, writeIdsBefore, connection.id)).map((connection) => connection.id);
    const idleDisconnectIds = saved.filter((connection) => resolveSimpleInheritance(connection.idle_disconnect_inherit, idleDisconnectIdsBefore, connection.id)).map((connection) => connection.id);
    const keepaliveIds = saved.filter((connection) => resolveSimpleInheritance(connection.keepalive_interval_inherit, keepaliveIdsBefore, connection.id)).map((connection) => connection.id);
    settingsStore.updateEditorSettings({
      globalConnectTimeoutSecs,
      connectTimeoutInheritConnectionIds: connectIds,
      globalQueryTimeoutSecs,
      queryTimeoutInheritConnectionIds: queryIds,
      writeTimeoutInheritConnectionIds: writeIds,
      idleDisconnectInheritConnectionIds: idleDisconnectIds,
      keepaliveIntervalInheritConnectionIds: keepaliveIds,
      timeoutInheritanceMigrationVersion: 2,
    });
    if (migrationVersion !== 2 || !sameIds(connectIds, [...connectIdsBefore]) || !sameIds(queryIds, [...queryIdsBefore]) || !sameIds(writeIds, [...writeIdsBefore]) || !sameIds(idleDisconnectIds, [...idleDisconnectIdsBefore]) || !sameIds(keepaliveIds, [...keepaliveIdsBefore])) {
      await settingsStore.persistEditorSettings();
    }
  }

  /** Writes are serialized, because a save that started earlier must land before
   *  the next one: an older snapshot committing after a newer one would leave the
   *  row stale and the poll would then adopt it over the newer local layout. */
  function queueSidebarLayoutSave(layout: SidebarLayout): { promise: Promise<void>; version: number } {
    sidebarLayoutRevision += 1;
    sidebarLayoutSaveVersion += 1;
    const version = sidebarLayoutSaveVersion;
    const snapshot = JSON.stringify(layout);
    const revision = sidebarLayoutRevision;
    const run = () => api.saveSidebarLayout(layout);
    // A write that fails once is retried before the guard opens again: the poll
    // only adopts remote layouts while memory matches the disk, so a save that
    // never retries would freeze external sync until the next local edit.
    const write = (retriesLeft: number): Promise<void> => {
      const save = sidebarLayoutSaveChain.then(run, run);
      sidebarLayoutSaveChain = save.then(
        () => undefined,
        () => undefined,
      );
      return save.catch((error: unknown) => {
        if (retriesLeft === 0 || version !== sidebarLayoutSaveVersion) throw error;
        return new Promise<void>((resolve, reject) => {
          // Each attempt owns its timer: cancelling another save's timer would leave
          // that save's promise pending forever (an awaiting deletion would hang).
          setTimeout(() => {
            if (version !== sidebarLayoutSaveVersion) {
              reject(error);
              return;
            }
            resolve();
          }, 1000);
        }).then(() => write(retriesLeft - 1));
      });
    };
    const tracked = write(3).then(() => {
      // Only a save that still describes the current layout counts as persisted;
      // if the user edited meanwhile, the guard stays closed until the follow-up
      // save lands.
      if (revision === sidebarLayoutRevision) sidebarLayoutPersisted = snapshot;
    });
    sidebarLayoutPersistInFlight = tracked;
    // Settling is not an edit: bumping the revision here would invalidate the
    // snapshot of the next queued save, so two overlapping saves would leave the
    // watermark stale and the poll would refuse to adopt remote changes forever.
    const settle = () => {
      if (sidebarLayoutPersistInFlight === tracked) sidebarLayoutPersistInFlight = null;
    };
    tracked.then(settle, settle);
    return { promise: tracked, version };
  }

  function persistSidebarLayoutDebounced() {
    if (layoutPersistTimer) clearTimeout(layoutPersistTimer);
    layoutPersistTimer = setTimeout(() => {
      layoutPersistTimer = null;
      void queueSidebarLayoutSave(sidebarLayout.value).promise.catch(() => {});
    }, 300);
  }

  /** Read the persisted layout once and adopt it when another process (MCP
   *  server, CLI, another window) rewrote it. Exported through the store so the
   *  ordering rules below are covered by a spec instead of by a live timer.
   *
   *  A poll never wins over a local edit: it is skipped while a persist is
   *  queued or in flight, discarded when anything bumped the revision during the
   *  read, and ignored when memory holds a layout the storage does not have yet. */
  async function syncSidebarLayoutOnce(): Promise<void> {
    if (sidebarLayoutSyncInFlight || sidebarLayoutDeletionEdits.size || layoutPersistTimer || sidebarLayoutPersistInFlight) return;
    const revision = sidebarLayoutRevision;
    const local = sidebarLayoutJson.value;
    if (sidebarLayoutPersisted !== null && local !== sidebarLayoutPersisted) return;
    sidebarLayoutSyncInFlight = true;
    try {
      const remote = await api.loadSidebarLayout();
      if (!remote || revision !== sidebarLayoutRevision) return;
      const remoteJson = JSON.stringify(remote);
      if (remoteJson === local) {
        sidebarLayoutPersisted = local;
        return;
      }
      const reconciled = reconcileLayout(
        connections.value.map((c) => c.id),
        remote,
      );
      const next = JSON.stringify(reconciled);
      if (next === local) {
        sidebarLayoutPersisted = local;
        return;
      }
      sidebarLayoutRevision += 1;
      sidebarLayout.value = reconciled;
      sidebarLayoutPersisted = next;
      rebuildTreeNodes();
    } catch {
      // Transient read failures are expected while another process rewrites the layout.
    } finally {
      sidebarLayoutSyncInFlight = false;
    }
  }

  /** Watch for layout changes made outside the app (Desktop MCP / CLI / another
   *  window). The interval only runs while the window is visible, and a focus
   *  change syncs immediately, so a hidden window does not poll forever. Web
   *  skips auto-sync so shared Docker layouts do not overwrite each browser's
   *  connection-group collapse state; use the sidebar refresh action instead. */
  function startSidebarLayoutSync(intervalMs = 1500) {
    if (!shouldStartSidebarLayoutAutoSync()) return;
    if (sidebarLayoutSyncTimer) return;
    const tick = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void syncSidebarLayoutOnce();
    };
    sidebarLayoutSyncTick = tick;
    sidebarLayoutSyncTimer = setInterval(tick, intervalMs);
    if (typeof window !== "undefined") {
      sidebarLayoutSyncTarget = window;
      sidebarLayoutSyncTarget.addEventListener("focus", tick);
    }
    if (typeof document !== "undefined") {
      sidebarLayoutSyncDocument = document;
      sidebarLayoutSyncDocument.addEventListener("visibilitychange", tick);
    }
  }

  function stopSidebarLayoutSync() {
    if (sidebarLayoutSyncTimer) clearInterval(sidebarLayoutSyncTimer);
    sidebarLayoutSyncTimer = null;
    if (sidebarLayoutSyncTarget && sidebarLayoutSyncTick) {
      sidebarLayoutSyncTarget.removeEventListener("focus", sidebarLayoutSyncTick);
    }
    sidebarLayoutSyncTarget = null;
    if (sidebarLayoutSyncDocument && sidebarLayoutSyncTick) {
      sidebarLayoutSyncDocument.removeEventListener("visibilitychange", sidebarLayoutSyncTick);
    }
    sidebarLayoutSyncDocument = null;
    sidebarLayoutSyncTick = null;
  }

  /** 表分组的 scope 一律从「解析到的容器」派生：simple 显示模式下表行带 schema
   * 而容器不带，直接用行字段算 key 会把读写劈成两份。入参可以是树行，也可以是
   * 只带身份字段的纯 scope 值（action 参数），后者按字段匹配容器。 */
  function resolveTableVGroupScope(node: TreeNode | TableVGroupScope): { scope: TableVGroupScope; scopeKey: string } | null {
    const scope = resolveTableVGroupScopeFromNode(treeNodes.value, node);
    const scopeKey = tableVGroupScopeKey(scope);
    return scopeKey ? { scope, scopeKey } : null;
  }

  /** 立即落盘全部待写布局（清防抖计时器与脏集合）：initFromDisk 等整体覆盖内存布局的
   *  路径必须先调用，否则窗口内 ≤300ms 的分组编辑会被旧快照静默回滚。 */
  async function flushTableVGroupPersist(): Promise<void> {
    if (tableVGroupPersistTimer) {
      clearTimeout(tableVGroupPersistTimer);
      tableVGroupPersistTimer = null;
    }
    if (!dirtyTableVGroupScopeKeys.size) return;
    const pending = [...dirtyTableVGroupScopeKeys];
    dirtyTableVGroupScopeKeys.clear();
    await Promise.all(
      pending.map((key) => {
        const layout = tableVGroupLayouts.value[key];
        return layout ? api.saveTableVGroups(key, layout).catch(() => {}) : Promise.resolve();
      }),
    );
  }

  function scheduleTableVGroupPersistFlush() {
    if (tableVGroupPersistTimer) clearTimeout(tableVGroupPersistTimer);
    tableVGroupPersistTimer = setTimeout(() => {
      tableVGroupPersistTimer = null;
      for (const key of dirtyTableVGroupScopeKeys) {
        const layout = tableVGroupLayouts.value[key];
        if (layout) api.saveTableVGroups(key, layout).catch(() => {});
      }
      dirtyTableVGroupScopeKeys.clear();
    }, 300);
  }

  /** 分组节点是显示层投影：按已解析的作用域重建容器子节点，容器里不留投影副本。 */
  function reprojectTableVGroupScope(scope: TableVGroupScope, scopeKey: string, tableName?: string, rowType?: string) {
    const container = findTableVGroupContainerNode(treeNodes.value, scope, tableName, rowType);
    if (!container?.children) return;
    if (scope.objectType === "databases") {
      container.children = applyTableVGroupsToChildren(stripTableVGroupsFromChildren(container.children), tableVGroupLayouts.value[scopeKey], scope);
      return;
    }
    if (container.children.some((child) => child.type === "group-tables" || isTreeGroupNodeType(child.type))) {
      container.children = stripTableVGroupsFromChildren(container.children);
      return;
    }
    const parent = findParentNode(treeNodes.value, container.id);
    if (parent?.children && !isDatabaseVGroupContainer(parent) && parent.children.some((child) => child.type === "group-tables" || isTreeGroupNodeType(child.type))) {
      parent.children = stripTableVGroupsFromChildren(parent.children);
    }
    container.children = applyTableVGroupsToChildren(stripTableVGroupsFromChildren(container.children), tableVGroupLayouts.value[scopeKey], scope);
  }

  async function loadMissingTableVGroupMembers(node: TreeNode, children: TreeNode[], load: TreeNodeLoadHandle, querySchema: string, effectiveSchema?: string, searchFilter?: string, tableNameFilter?: TableNameFilter): Promise<TreeNode[]> {
    // Search remains a filtered projection. A complete listing already establishes
    // which members exist; only a partial unfiltered list needs supplementation.
    if (!node.connectionId || node.database == null || searchFilter || tableVGroupKindOfContainerNode(node) !== "tables" || !hasTableTreeLoadMore(children)) return children;
    const resolved = resolveTableVGroupScope(node);
    if (!resolved) return children;
    const loadedNames = collectTableTreeNames(children);
    const memberNames = () => missingTableVGroupMemberNames(tableVGroupLayouts.value[resolved.scopeKey], loadedNames, tableNameFilter);
    const missing = memberNames();
    if (!missing.length) return children;

    // HTTP list requests encode filters in the URL. Bound each batch by encoded
    // length so long/non-ASCII identifiers do not exceed proxy request limits.
    const batches: string[][] = [];
    let batch: string[] = [];
    let encodedLength = 0;
    for (const name of missing) {
      const pattern = name.replace(/[\\%_]/g, "\\$&");
      const length = encodeURIComponent(JSON.stringify(pattern)).length + 3;
      if (batch.length && encodedLength + length > 2000) {
        batches.push(batch);
        batch = [];
        encodedLength = 0;
      }
      batch.push(pattern);
      encodedLength += length;
    }
    if (batch.length) batches.push(batch);
    const tables: TableInfo[] = [];
    for (const includePatterns of batches) {
      if (!treeNodeLoadTarget(load)) return children;
      tables.push(...(await withMetadataLoadTimeout(node.connectionId, api.listTables(node.connectionId, node.database, querySchema, undefined, undefined, undefined, ["TABLE"], node.catalog, { includePatterns, excludePatterns: tableNameFilter?.excludePatterns ?? [] }), "tables")));
    }
    // A group may have been deleted/moved while metadata was loading. Only
    // publish members that still belong to the current layout, by exact name.
    const wanted = new Set(memberNames());
    // Case-insensitive name filters can return the same table across batches.
    // Keep distinct case-sensitive names, but count each real table only once.
    const uniqueTables = [...new Map(tables.filter((table) => wanted.has(table.name)).map((table) => [table.name, table])).values()];
    const members =
      node.type === "group-tables"
        ? objectGroupChildrenFromObjects({ node, parentNodeId: objectGroupRefreshParentId(node) ?? node.id, effectiveSchema, objectTypes: ["TABLE"], objects: mergeTableInfosIntoObjects([], uniqueTables, effectiveSchema) })
        : buildTableTreeNodes({ nodeId: node.id, connectionId: node.connectionId, database: node.database, schema: effectiveSchema, catalog: node.catalog, tables: uniqueTables });
    return [...children, ...members.filter((child) => child.type === "table")];
  }

  /** 分组成员回收：只有「本 scope 的完整列表」才能判定成员存亡。
   *  同一连接下并存多种列表：各分组容器（tables/views/procedures/triggers 各自的
   *  完整列表）、非分组容器列表、以及分页中间态。非本容器类别的列表或分页结果作为
   *  依据会把有效成员误删并持久化，故列表语义由调用点声明（`completeTableList`），
   *  本函数复核容器类别与分页态，回收范围限定容器自身类别（objectType）。 */
  function pruneTableVGroupStaleMembers(parent: TreeNode, children: TreeNode[], completeTableList: boolean) {
    const kind = tableVGroupKindOfContainerNode(parent);
    if (!kind || !completeTableList) return;
    const resolved = resolveTableVGroupScope(parent);
    const layout = resolved ? tableVGroupLayouts.value[resolved.scopeKey] : undefined;
    if (!resolved || !hasTableVGroupEntries(layout)) return;
    if (hasTableTreeLoadMore(children)) return;
    const keepNames = collectTableTreeNames(stripTableVGroupsFromChildren(children), kind);
    const next = pruneTableVGroupMembersOp(layout, keepNames);
    if (next === layout) return;
    updateTableVGroupLayout(resolved.scope, resolved.scopeKey, next);
  }

  /** 写入某作用域的布局：即时重投影 + 合并 300ms 后落盘。作用域须已解析出 scopeKey。 */
  function updateTableVGroupLayout(scope: TableVGroupScope, scopeKey: string, nextLayout: TableVGroupLayout, tableName?: string, rowType?: string) {
    tableVGroupLayouts.value = { ...tableVGroupLayouts.value, [scopeKey]: nextLayout };
    dirtyTableVGroupScopeKeys.add(scopeKey);
    scheduleTableVGroupPersistFlush();
    reprojectTableVGroupScope(scope, scopeKey, tableName, rowType);
  }

  /** 分组变更的统一入口：读当前布局 → 变换 → 写回。作用域不可解析或尚无布局时跳过。 */
  function updateTableVGroupLayoutFor(scope: TableVGroupScope, transform: (layout: TableVGroupLayout) => TableVGroupLayout, tableName?: string, rowType?: string) {
    const resolved = resolveTableVGroupScope(scope);
    if (!resolved) return;
    const current = tableVGroupLayouts.value[resolved.scopeKey];
    if (!current) return;
    updateTableVGroupLayout(resolved.scope, resolved.scopeKey, transform(current), tableName, rowType);
  }

  function rebuildTreeNodes() {
    const existingNodesMap = new Map<string, TreeNode>();
    const collectExisting = (nodes: TreeNode[]) => {
      for (const node of nodes) {
        existingNodesMap.set(node.id, node);
        if (node.children) collectExisting(node.children);
      }
    };
    collectExisting(treeNodes.value);

    const freshNodes = buildTreeNodesFromLayout(sidebarLayout.value, connections.value, pinnedTreeNodeIds.value);
    const mergeState = (nodes: TreeNode[]): TreeNode[] =>
      nodes.map((node) => {
        const existing = existingNodesMap.get(node.id);
        if (node.type === "connection-group") {
          return inheritNaturalTreeNodeOrder(node, { ...node, children: mergeState(node.children || []) });
        }
        if (existing && node.type === "connection") {
          return inheritNaturalTreeNodeOrder(node, {
            ...existing,
            label: node.label,
            comment: node.comment,
            sidebarColor: node.sidebarColor,
            searchAliases: node.searchAliases,
            pinned: node.pinned,
            children: withSavedSqlRoot(node.connectionId!, existing.children || [], existing),
          });
        }
        if (node.type === "connection" && node.connectionId) {
          return inheritNaturalTreeNodeOrder(node, { ...node, children: withSavedSqlRoot(node.connectionId, node.children || []) });
        }
        return node;
      });
    const mergedNodes = mergeState(freshNodes);
    const migratedPins = migrateLegacyPinnedTreeNodeOrder(mergedNodes, pinnedTreeNodeOrder.value);
    if (migratedPins.changed) {
      setPinnedTreeNodeOrder(migratedPins.order);
      persistPinnedTreeNodeIds();
    }
    syncPinnedTreeState(mergedNodes);
    treeNodes.value = mergedNodes;
  }

  function markSidebarLayoutPlacementsEdited(ids: readonly string[]) {
    for (const edits of sidebarLayoutDeletionEdits) {
      for (const id of ids) edits.add(id);
    }
  }

  function updateLayoutWithoutRebuild(nextLayout: SidebarLayout) {
    // Bump before touching the layout: a poll that started while this edit was in
    // flight must not be allowed to overwrite it just because the debounce has not
    // fired yet.
    sidebarLayoutRevision += 1;
    sidebarLayout.value = nextLayout;
    persistSidebarLayoutDebounced();
  }

  function updateLayoutAndRebuild(nextLayout: SidebarLayout) {
    // Bump before touching the layout: a poll that started while this edit was in
    // flight must not be allowed to overwrite it just because the debounce has not
    // fired yet.
    sidebarLayoutRevision += 1;
    sidebarLayout.value = nextLayout;
    rebuildTreeNodes();
    persistSidebarLayoutDebounced();
  }

  async function removeConnectionGroups(groupIds: Iterable<string>, deleteConnections = false): Promise<string[]> {
    const uniqueGroupIds = [...new Set(groupIds)];
    const connectionIds = deleteConnections ? connectionIdsInGroupsOp(sidebarLayout.value, uniqueGroupIds) : [];
    return runConnectionConfigWrites(connectionIds, () => removeConnectionGroupsInQueue(uniqueGroupIds, connectionIds));
  }

  async function removeConnectionGroupsInQueue(uniqueGroupIds: string[], requestedConnectionIds: string[]): Promise<string[]> {
    const previousLayout = sidebarLayout.value;
    const connectionIds = requestedConnectionIds.filter((id) => connections.value.some((connection) => connection.id === id));
    const oneTimeIds = connectionIds.filter((id) => getConfig(id)?.one_time === true);
    const removedConnectionIds = new Set(connectionIds);
    // 删除策略需要连接配置，applyConnectionRemoval 之后就读不到了，先抓快照。
    const removedConnectionConfigs = connectionIds.map((id) => getConfig(id)).filter((config): config is ConnectionConfig => !!config);
    const nextConnections = removedConnectionIds.size ? connections.value.filter((connection) => !removedConnectionIds.has(connection.id)) : connections.value;
    let layoutAfterConnectionRemoval = previousLayout;
    for (const id of removedConnectionIds) layoutAfterConnectionRemoval = removeConnectionFromSidebarLayout(layoutAfterConnectionRemoval, id);
    let nextLayout = deleteGroupsOp(layoutAfterConnectionRemoval, uniqueGroupIds);
    if (nextLayout === previousLayout && nextConnections === connections.value) return [];

    const applyGroupDeletion = (layout: SidebarLayout) => {
      let next = layout;
      for (const id of removedConnectionIds) next = removeConnectionFromSidebarLayout(next, id);
      return deleteGroupsOp(next, uniqueGroupIds);
    };
    await persistConnectionDeletion(nextConnections, applyGroupDeletion);
    nextLayout = applyGroupDeletion(sidebarLayout.value);
    if (removedConnectionIds.size) {
      await finalizeRemovedConnectionCaches(removedConnectionIds);
      applyConnectionRemoval(removedConnectionIds, nextLayout);
      purgeTableVGroupsForConnections(removedConnectionIds);
      // 删除已经落盘完成；页签处理失败只告警，不能让已成功的删除以异常收场。
      try {
        await applyDeletedConnectionTabHandling(removedConnectionConfigs);
      } catch (error) {
        console.warn("[DBX][connection:delete:tab-handling-failed]", { connectionIds: [...removedConnectionIds], error });
      }
    } else {
      sidebarLayout.value = nextLayout;
      rebuildTreeNodes();
    }
    await cleanupRemovedOneTimeConnections(oneTimeIds);

    const remainingGroupIds = new Set(nextLayout.groups.map((group) => group.id));
    const removedGroupIds = new Set(previousLayout.groups.filter((group) => !remainingGroupIds.has(group.id)).map((group) => group.id));
    if (removedGroupIds.size) {
      const nextPinnedOrder = pinnedTreeNodeOrder.value.filter((pinId) => !removedGroupIds.has(pinId));
      if (nextPinnedOrder.length !== pinnedTreeNodeOrder.value.length) {
        setPinnedTreeNodeOrder(nextPinnedOrder);
        persistPinnedTreeNodeIds();
      }
      selectedTreeNodeIds.value = selectedTreeNodeIds.value.filter((id) => !removedGroupIds.has(id));
      if (selectedTreeNodeId.value && removedGroupIds.has(selectedTreeNodeId.value)) selectedTreeNodeId.value = null;
      if (treeSelectionAnchorId.value && removedGroupIds.has(treeSelectionAnchorId.value)) treeSelectionAnchorId.value = null;
      if (!selectedTreeNodeIds.value.length) connectionMultiSelectActive.value = false;
    }
    return connectionIds;
  }

  function collapseAllTreeNodes() {
    const nextLayout = collapseAllGroupsOp(sidebarLayout.value);
    collapseExpandedTreeNodes(treeNodes.value);
    updateLayoutWithoutRebuild(nextLayout);
  }

  async function refreshAllTree() {
    const expandedIds = collectExpandedNodeIds(treeNodes.value);
    const refreshExpandedNodes = async (nodes: TreeNode[]) => {
      for (const node of nodes) {
        if (node.type === "connection-group") {
          if (node.children) await refreshExpandedNodes(node.children);
          continue;
        }
        if (!expandedIds.has(node.id)) continue;
        if (node.connectionId && !connectedIds.value.has(node.connectionId)) continue;
        clearLoadedChildrenCache(node.id);
        node.children = [];
        await loadTreeNodeChildren(node, { force: true });
        await restoreExpandedChildren(node, expandedIds, { force: true });
      }
    };
    await refreshExpandedNodes(treeNodes.value);
  }

  async function refreshSidebarObjectPagination() {
    const isDirectObjectParent = (node: TreeNode) => {
      if (!node.children || node.children.length === 0) return false;
      return node.children.some(
        (child) => child.type === "table" || child.type === "view" || child.type === "materialized_view" || child.type === "procedure" || child.type === "function" || child.type === "sequence" || child.type === "package" || child.type === "package-body" || child.type === "load-more",
      );
    };
    const refreshNodes = async (nodes: TreeNode[]) => {
      for (const node of nodes) {
        if (node.type === "connection-group") {
          if (node.children) await refreshNodes(node.children);
          continue;
        }
        // !node.tableName is generic: table-level structure groups (columns/indexes/fkeys/constraints/partitions/table triggers)
        // stay off the schema-level object-group loader, not just triggers.
        if (objectTypesForGroupNode(node.type) && !node.tableName) {
          if (node.connectionId && connectedIds.value.has(node.connectionId)) {
            clearLoadedChildrenCache(node.id);
            if (node.isExpanded) {
              await loadObjectGroupChildren(node, { force: true });
            } else if (node.children) {
              node.children = [];
            }
          }
          continue;
        }
        if (sidebarNavigationSettings(settingsStore.editorSettings, node.connectionId).sidebarObjectDisplay === "simple" && (node.type === "database" || node.type === "schema" || node.type === "linked-server-schema")) {
          if (isDirectObjectParent(node)) {
            if (node.connectionId && connectedIds.value.has(node.connectionId)) {
              clearLoadedChildrenCache(node.id);
              if (node.isExpanded) {
                await refreshTreeNode(node);
              } else {
                node.children = [];
              }
            }
            continue;
          }
          if (node.children) await refreshNodes(node.children);
          continue;
        }
        if (node.children) await refreshNodes(node.children);
      }
    };
    await refreshNodes(treeNodes.value);
  }

  async function exportConnectionsToFile(protection: ConnectionExportProtection, selectedConnectionIds?: Iterable<string>) {
    if (protection.mode === "encrypted" && !protection.passphrase) throw new Error("passphrase_required");

    const tunnelProfileStore = useTunnelProfileStore();
    await tunnelProfileStore.init();
    // Older DBX versions ignore inheritance flags, so always include the
    // effective numeric values as a backward-compatible snapshot.
    const exportedConnections = snapshotConnectionsForExport(connections.value, {
      connectTimeoutSecs: () => settingsStore.editorSettings.globalConnectTimeoutSecs,
      queryTimeoutSecs: () => settingsStore.editorSettings.globalQueryTimeoutSecs,
      writeTimeoutSecs: () => settingsStore.editorSettings.globalWriteTimeoutSecs,
      idleDisconnectSecs: () => settingsStore.editorSettings.globalIdleDisconnectSecs,
      keepaliveIntervalSecs: () => settingsStore.editorSettings.globalKeepaliveIntervalSecs,
    });
    const exportData = buildConnectionConfigBundle(exportedConnections, sidebarLayout.value, tunnelProfileStore.profiles, selectedConnectionIds);
    const json = JSON.stringify(exportData);
    let content: string;
    if (protection.mode === "encrypted") {
      const { encryptConfig } = await import("@/lib/backend/configCrypto");
      const payload = await encryptConfig(json, protection.passphrase);
      content = JSON.stringify(payload, null, 2);
    } else {
      const scrubbedData = {
        ...exportData,
        connections: exportData.connections.map(scrubConnectionForPlaintextExport),
        tunnelProfiles: exportData.tunnelProfiles?.map(scrubTunnelProfileForPlaintextExport),
      };
      content = JSON.stringify(scrubbedData, null, 2);
    }

    if (isTauriRuntime()) {
      const { save } = await import("@tauri-apps/plugin-dialog");
      const { writeTextFile } = await import("@tauri-apps/plugin-fs");
      const path = await save({
        filters: [{ name: "JSON", extensions: ["json"] }],
        defaultPath: "dbx-connections.json",
      });
      if (!path) return "cancelled" as const;
      await writeTextFile(path, content);
    } else {
      const blob = new Blob([content], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "dbx-connections.json";
      a.click();
      URL.revokeObjectURL(url);
    }
    return "saved" as const;
  }

  function bytesToBase64(bytes: Uint8Array) {
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.slice(i, i + chunkSize));
    }
    return btoa(binary);
  }

  function siblingCredentialsPath(path: string) {
    const fileName = path.split(/[\\/]/).pop() || "";
    const credentialsFile = fileName.startsWith("data-sources-") ? fileName.replace(/^data-sources/, "credentials-config") : "credentials-config.json";
    return path.replace(/[^\\/]+$/, credentialsFile);
  }

  const { pick: pickImportFiles } = createBrowserFilePicker();

  async function readDbeaverImportFile(): Promise<{ content: string; encrypted: boolean } | null> {
    let dataSources: string;
    let credentialsBase64 = "";

    if (isTauriRuntime()) {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const { readTextFile, readFile } = await import("@tauri-apps/plugin-fs");
      const path = await open({
        filters: [{ name: "DBeaver Data Sources", extensions: ["json"] }],
        multiple: false,
      });
      if (!path) return null;
      const dataSourcesPath = path as string;
      dataSources = await readTextFile(dataSourcesPath);
      try {
        credentialsBase64 = bytesToBase64(await readFile(siblingCredentialsPath(dataSourcesPath)));
      } catch {
        credentialsBase64 = "";
      }
    } else {
      const fileList = await pickImportFiles(".json", true);
      if (!fileList.length) return null;
      const dataSourcesFile = fileList.find((file) => /^data-sources.*\.json$/i.test(file.name)) || fileList.find((file) => !/^credentials-config.*\.json$/i.test(file.name));
      const credentialsFile = fileList.find((file) => /^credentials-config.*\.json$/i.test(file.name));
      if (!dataSourcesFile) throw new Error("Select DBeaver data-sources.json");
      dataSources = await dataSourcesFile.text();
      if (credentialsFile) {
        credentialsBase64 = bytesToBase64(new Uint8Array(await credentialsFile.arrayBuffer()));
      }
    }

    return {
      content: JSON.stringify({ format: "dbeaver-import", dataSources, credentialsBase64 }),
      encrypted: false,
    };
  }

  async function readDataGripImportFile(): Promise<{ content: string; encrypted: boolean } | null> {
    let dataSources: string;
    let dataSourcesLocal = "";
    let dbForestConfig = "";

    if (isTauriRuntime()) {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const { readTextFile } = await import("@tauri-apps/plugin-fs");
      const { matchDataGripImportFiles } = await import("@/lib/imports/datagripImport");
      const paths = await open({
        multiple: true,
        filters: [{ name: "DataGrip configuration files", extensions: ["xml"] }],
        title: i18n.global.t("configExport.importDatagripDialogTitle"),
      });
      if (!paths || paths.length === 0) return null;
      // Tauri's fs scope authorizes only the exact paths picked in the dialog,
      // so every file read below must be explicitly selected — sibling files in
      // the same directory (e.g. dataSources.local.xml) are NOT readable.
      let picked: { dataSources: string; local?: string; forest?: string };
      try {
        picked = matchDataGripImportFiles(Array.isArray(paths) ? paths : [paths]);
      } catch (error) {
        if ((error as Error & { code?: string })?.code === "DATAGRIP_IMPORT_MISSING_DATASOURCES") {
          throw new Error(i18n.global.t("configExport.importDatagripSelectFiles"));
        }
        throw error;
      }
      dataSources = await readTextFile(picked.dataSources);
      if (picked.local) {
        dataSourcesLocal = await readTextFile(picked.local);
      } else {
        try {
          const siblingLocal = picked.dataSources.replace(/[^\\/]+$/, "dataSources.local.xml");
          dataSourcesLocal = await readTextFile(siblingLocal);
        } catch {
          console.warn("[DataGrip Import] dataSources.local.xml not selected or readable; usernames will fall back to defaults");
        }
      }
      if (picked.forest) {
        dbForestConfig = await readTextFile(picked.forest);
      } else {
        try {
          const siblingForest = picked.dataSources.replace(/[^\\/]+$/, "db-forest-config.xml");
          dbForestConfig = await readTextFile(siblingForest);
        } catch {
          console.warn("[DataGrip Import] db-forest-config.xml not selected or readable; legacy group tree skipped");
        }
      }
    } else {
      const fileList = await pickImportFiles(".xml", true);
      if (!fileList.length) return null;
      const dsFile = fileList.find((f) => /^dataSources\.xml$/i.test(f.name));
      const localFile = fileList.find((f) => /^dataSources\.local\.xml$/i.test(f.name));
      const forestFile = fileList.find((f) => /^db-forest-config\.xml$/i.test(f.name));
      if (!dsFile) throw new Error("Select dataSources.xml");
      dataSources = await dsFile.text();
      if (localFile) {
        dataSourcesLocal = await localFile.text();
      }
      if (forestFile) {
        dbForestConfig = await forestFile.text();
      }
    }

    return {
      content: JSON.stringify({ format: "datagrip-import", dataSources, dataSourcesLocal, dbForestConfig }),
      encrypted: false,
    };
  }

  async function readSqlarkImportFile(): Promise<{ content: string; encrypted: boolean } | null> {
    let bytes: Uint8Array;
    let fileName = "";

    if (isTauriRuntime()) {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const { readFile } = await import("@tauri-apps/plugin-fs");
      const path = await open({
        filters: [{ name: "SQLark (.zip, .xml)", extensions: ["zip", "xml"] }],
        multiple: false,
      });
      if (!path) return null;
      fileName = String(path);
      // Read raw bytes so ZIP archives stay intact and XML files can be decoded
      // regardless of UTF-8 BOM or UTF-16 encoding.
      bytes = await readFile(fileName);
    } else {
      const [file] = await pickImportFiles(".zip,.xml");
      if (!file) return null;
      bytes = new Uint8Array(await file.arrayBuffer());
      fileName = file.name;
    }

    const isZipMagic = bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
    const isZipExt = /\.zip$/i.test(fileName);
    const isXmlExt = /\.xml$/i.test(fileName);
    if (!isZipMagic && (isXmlExt || !isZipExt)) {
      const { decodeImportFileText } = await import("@/lib/common/decodeText");
      const xmlContent = decodeImportFileText(bytes);
      if (isXmlExt || xmlContent.trimStart().startsWith("<")) {
        return { content: JSON.stringify({ format: "sqlark-import", xmlContent }), encrypted: false };
      }
    }

    return { content: JSON.stringify({ format: "sqlark-import", zipBase64: bytesToBase64(bytes) }), encrypted: false };
  }

  async function readImportFile(source: ImportSource = "dbx"): Promise<{ content: string; encrypted: boolean } | null> {
    if (source === "sqlark") return readSqlarkImportFile();
    if (source === "dbeaver") return readDbeaverImportFile();
    if (source === "datagrip") return readDataGripImportFile();

    let content: string;

    if (isTauriRuntime()) {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const { readFile } = await import("@tauri-apps/plugin-fs");
      const { decodeImportFileText } = await import("@/lib/common/decodeText");
      const path = await open({
        filters: source === "another-redis" ? [{ name: "Another Redis Desktop Manager", extensions: ["ano"] }] : source === "navicat" ? [{ name: "Navicat Connection Export", extensions: ["ncx", "xml"] }] : [{ name: source === "rdm" ? "RedisDesktopManager JSON" : "DBX JSON", extensions: ["json"] }],
        multiple: false,
      });
      if (!path) return null;
      // Raw bytes: Navicat 17 macOS exports can be UTF-16 (#10666), which
      // readTextFile would reject as invalid UTF-8.
      content = decodeImportFileText(await readFile(path as string));
    } else {
      const [file] = await pickImportFiles(source === "another-redis" ? ".ano" : source === "navicat" ? ".ncx,.xml" : ".json");
      if (!file) return null;
      const { decodeImportFileText } = await import("@/lib/common/decodeText");
      content = decodeImportFileText(await file.arrayBuffer());
    }

    if (source === "rdm") return { content: JSON.stringify({ format: "rdm-import", content }), encrypted: false };
    if (source === "another-redis") return { content: JSON.stringify({ format: "another-redis-import", content }), encrypted: false };
    if (content.trimStart().startsWith("<")) {
      return { content, encrypted: false };
    }

    const { isEncryptedConfig } = await import("@/lib/backend/configCrypto");
    const parsed = JSON.parse(content);
    return { content, encrypted: isEncryptedConfig(parsed) };
  }

  async function parseConnectionsImport(content: string, passphrase: string | null): Promise<ConnectionConfigBundle> {
    lastSqlarkImportStats.value = { passwords: 0, skipped: 0, skippedSsh: [] };
    if (!passphrase && content.trimStart().startsWith("<")) {
      const { isSqlarkXmlDocument, parseSqlarkXmlImport } = await import("@/lib/imports/sqlarkImport");
      if (isSqlarkXmlDocument(content)) {
        const result = await parseSqlarkXmlImport(content);
        lastSqlarkImportStats.value = { passwords: result.passwordCount, skipped: result.skippedCount, skippedSsh: result.skippedSshConnections };
        return { connections: result.connections, layout: result.layout };
      }
      const { parseNavicatConnections } = await import("@/lib/imports/navicatImport");
      return { connections: await parseNavicatConnections(content) };
    }

    if (!passphrase) {
      const payload: unknown = JSON.parse(content);
      if (payload && typeof payload === "object" && "format" in payload && payload.format === "another-redis-import") {
        if (!("content" in payload) || typeof payload.content !== "string") throw new Error("Another Redis Desktop Manager: invalid import payload.");
        const { parseAnotherRedisImport } = await import("@/lib/imports/anotherRedisImport");
        return parseAnotherRedisImport(payload.content);
      }
      if (payload && typeof payload === "object" && "format" in payload && payload.format === "rdm-import") {
        if (!("content" in payload) || typeof payload.content !== "string") throw new Error("RedisDesktopManager: invalid import payload.");
        const { parseRedisDesktopManagerImport } = await import("@/lib/imports/redisDesktopManagerImport");
        return parseRedisDesktopManagerImport(payload.content);
      }
      const { isSqlarkImportPayload, parseSqlarkImport } = await import("@/lib/imports/sqlarkImport");
      if (isSqlarkImportPayload(payload)) {
        const result = await parseSqlarkImport(payload);
        lastSqlarkImportStats.value = { passwords: result.passwordCount, skipped: result.skippedCount, skippedSsh: result.skippedSshConnections };
        return { connections: result.connections, layout: result.layout };
      }
      const { isDbeaverImportPayload, parseDbeaverImport } = await import("@/lib/imports/dbeaverImport");
      const { isDataGripImportPayload, parseDataGripImport } = await import("@/lib/imports/datagripImport");
      if (isDataGripImportPayload(content)) {
        const payload = JSON.parse(content) as {
          format: "datagrip-import";
          dataSources: string;
          dataSourcesLocal?: string;
          dbForestConfig?: string;
        };
        pendingDataGripPayload = payload;
        const result = parseDataGripImport(payload);
        lastDataGripFallbackUsernamesCount.value = result.fallbackUsernamesCount || 0;
        return { connections: result.connections, layout: result.layout };
      }
      if (isDbeaverImportPayload(content)) {
        const result = await parseDbeaverImport(content);
        return { connections: result.connections, layout: result.layout };
      }
      return parseConnectionConfigObject(JSON.parse(content));
    }

    const { decryptConfig } = await import("@/lib/backend/configCrypto");
    const json = await decryptConfig(JSON.parse(content), passphrase);
    return parseConnectionConfigObject(JSON.parse(json));
  }

  async function applyConnectionsImport(preview: ConnectionConfigBundle, selectedConnectionIds?: Iterable<string>): Promise<{ count: number; layout?: SidebarLayout }> {
    const selected = selectConnectionConfigBundle(preview, selectedConnectionIds);
    const importedTunnelProfileStore = useTunnelProfileStore();
    await importedTunnelProfileStore.init();
    const imported = prepareConnectionConfigImport(
      selected,
      connections.value,
      importedTunnelProfileStore.profiles.map((profile) => profile.id),
      uuid,
    );
    if (imported.tunnelProfiles?.length) {
      await importedTunnelProfileStore.saveProfiles([...importedTunnelProfileStore.profiles, ...imported.tunnelProfiles]);
    }
    for (const connection of imported.connections) await addConnection(normalizeConnection(connection));
    return { count: imported.connections.length, layout: imported.layout };
  }

  async function importConnectionsFromFile(content: string, passphrase: string | null, selectedConnectionIds?: Iterable<string>): Promise<{ count: number; layout?: SidebarLayout }> {
    const preview = await parseConnectionsImport(content, passphrase);
    return applyConnectionsImport(preview, selectedConnectionIds);
  }

  /** Read macOS Keychain passwords for DataGrip connections and update them. */
  async function applyDataGripKeychainPasswords(): Promise<number> {
    const payload = pendingDataGripPayload;
    pendingDataGripPayload = null;
    if (!payload) return 0;

    try {
      const { getDataGripUuidMap, datagripKeychainService } = await import("@/lib/imports/datagripImport");
      // dedupKey → DataGrip UUID
      const uuidMap = getDataGripUuidMap(payload);
      if (uuidMap.size === 0) return 0;

      // Build service names for batch Keychain read
      const dedupKeyToService = new Map<string, string>();
      const services: string[] = [];
      for (const [dedupKey, dgUuid] of uuidMap) {
        const service = datagripKeychainService(dgUuid);
        dedupKeyToService.set(dedupKey, service);
        services.push(service);
      }

      // Call Tauri command to read Keychain
      const results: [string, string][] = await api.readKeychainPasswords(services);

      // Build service → password map
      const passwordByService = new Map<string, string>();
      for (const [service, password] of results) {
        if (password) passwordByService.set(service, password);
      }

      // Update connections that have passwords (match by name/host/port)
      let filled = 0;
      const changed: ConnectionConfig[] = [];
      const updated = connections.value.map((conn) => {
        const dedupKey = [conn.name, conn.host, conn.port, conn.database || ""].join("\u0000");
        const service = dedupKeyToService.get(dedupKey);
        if (!service) return conn;
        const password = passwordByService.get(service);
        if (password) {
          filled++;
          if (password === conn.password) return conn;
          const next = { ...conn, password };
          changed.push(next);
          return next;
        }
        return conn;
      });

      if (filled > 0) {
        connections.value = updated;
        await persistConnections(changed);
      }
      return filled;
    } catch (e) {
      console.warn("[DataGrip Import] Keychain read failed:", e);
      return 0;
    }
  }

  function applySidebarLayout(layout: SidebarLayout) {
    // Import/merge is an explicit placement decision too; recovery must not
    // move its connections back into groups removed by an older deletion.
    markSidebarLayoutPlacementsEdited([
      ...layout.order.filter((entry) => entry.type === "connection").map((entry) => entry.id),
      ...connectionIdsInGroupsOp(
        layout,
        layout.groups.map((group) => group.id),
      ),
    ]);
    const reconciledLayout = reconcileLayout(
      connections.value.map((c) => c.id),
      mergeSidebarLayout(sidebarLayout.value, layout),
    );
    updateLayoutAndRebuild(reconciledLayout);
  }

  async function reloadFromDisk() {
    // An external change may arrive after an in-flight reload read its snapshot.
    // Wait for it, then read again instead of joining that stale snapshot.
    await initFromDiskPromise;
    await initFromDisk();
  }

  async function initFromDisk() {
    // Connection normalization and timeout migration depend on persisted global
    // settings. Startup helpers may initialize connections before App.initApp().
    await settingsStore.initEditorSettings();
    if (!initFromDiskPromise) {
      initFromDiskPromise = (async () => {
        const startingConfigFingerprints = new Map(connections.value.map((connection) => [connection.id, connectionConfigFingerprint(connection)]));
        // 整体覆盖内存布局前，先落盘窗口内未写盘的分组编辑（防止 300ms 防抖窗口
        // 内的编辑被备份轮询/重载带回的旧快照静默回滚）。
        await flushTableVGroupPersist();
        // A save pending at the start can finish before the read returns
        // without bumping the revision. Protect that local edit as well.
        const layoutRevisionBeforeRead = sidebarLayoutRevision;
        const layoutWritePending = () => sidebarLayoutDeletionEdits.size > 0 || layoutPersistTimer !== null || sidebarLayoutPersistInFlight !== null;
        const writingAtStart = layoutWritePending();
        const [pinnedOrder, saved, , loadedTableVGroups, savedLayout] = await Promise.all([loadPinnedTreeNodeOrder(), api.loadConnections(settingsStore.editorSettings.sidebarShowUserAdmin !== false), tunnelProfileStore.init(), api.loadTableVGroups(), api.loadSidebarLayout()]);
        setPinnedTreeNodeOrder(pinnedOrder);
        await migrateTimeoutInheritance(saved);
        const currentById = new Map(connections.value.map((connection) => [connection.id, connection]));
        const loadedConnections = saved.map(normalizeConnection).map((loadedConfig) => {
          const currentConfig = currentById.get(loadedConfig.id);
          const startingFingerprint = startingConfigFingerprints.get(loadedConfig.id);
          if (currentConfig && (startingFingerprint === undefined || connectionConfigFingerprint(currentConfig) !== startingFingerprint)) {
            return currentConfig;
          }
          return loadedConfig;
        });
        const loadedIds = new Set(loadedConnections.map((connection) => connection.id));
        // One-time deep-link connections are intentionally filtered from disk
        // persistence. Keep them in the live list when an unrelated disk reload
        // (for example, the scheduled-backup poll) completes while they are open.
        const runtimeOneTimeConnections = connections.value.filter((connection) => connection.one_time === true && !loadedIds.has(connection.id));
        connections.value = [...loadedConnections, ...runtimeOneTimeConnections];
        const changedTimeouts = loadedConnections.filter(
          (connection, index) =>
            (connection.connect_timeout_inherit === true && connection.connect_timeout_secs !== saved[index]?.connect_timeout_secs) ||
            (connection.query_timeout_inherit === true && connection.query_timeout_secs !== saved[index]?.query_timeout_secs) ||
            (connection.write_timeout_inherit === true && connection.write_timeout_secs !== saved[index]?.write_timeout_secs) ||
            (connection.idle_disconnect_inherit === true && connection.idle_disconnect_secs !== saved[index]?.idle_disconnect_secs) ||
            (connection.keepalive_interval_inherit === true && connection.keepalive_interval_secs !== saved[index]?.keepalive_interval_secs),
        );
        await persistConnections(changedTimeouts);
        syncTimeoutInheritanceBackup();
        // 旧版本写下的行可能缺字段（如 version），一律归一化后再进内存，避免脏数据被原样写回。
        tableVGroupLayouts.value = Object.fromEntries(Object.entries(loadedTableVGroups ?? {}).map(([scopeKey, layout]) => [scopeKey, normalizeTableVGroupLayoutOp(layout)]));
        const currentLayout = sidebarLayout.value.groups.length || sidebarLayout.value.order.length ? sidebarLayout.value : null;
        const hasPendingLayoutWrite = writingAtStart || layoutWritePending();
        const editedWhileReading = layoutRevisionBeforeRead !== sidebarLayoutRevision;
        sidebarLayout.value =
          hasPendingLayoutWrite || editedWhileReading
            ? reconcileLayout(
                connections.value.map((c) => c.id),
                sidebarLayout.value,
              )
            : reconcileLayout(
                connections.value.map((c) => c.id),
                savedLayout ?? currentLayout,
              );
        if (hasPendingLayoutWrite || editedWhileReading) {
          // Keep the live layout, but make sure a poll that started before this
          // reload cannot adopt the same stale snapshot afterwards.
          sidebarLayoutRevision += 1;
        } else {
          sidebarLayoutRevision += 1;
          sidebarLayoutPersisted = sidebarLayoutJson.value;
        }
        rebuildTreeNodes();
        // Reloaded layouts must also replace projections retained by connection state merging.
        const reprojectDatabases = (nodes: TreeNode[]) => {
          for (const node of nodes) {
            if (isDatabaseVGroupContainer(node) && node.connectionId && node.children) {
              const scope: TableVGroupScope = { connectionId: node.connectionId, catalog: node.type === "doris-catalog" ? node.catalog : undefined, objectType: "databases" };
              node.children = applyTableVGroupsToChildren(stripTableVGroupsFromChildren(node.children), tableVGroupLayouts.value[tableVGroupScopeKey(scope)!], scope);
            }
            if (node.children) reprojectDatabases(node.children);
          }
        };
        reprojectDatabases(treeNodes.value);
      })().finally(() => {
        initFromDiskPromise = null;
      });
    }
    await initFromDiskPromise;
    startSidebarLayoutSync();
  }

  function addEphemeralConnection(config: ConnectionConfig) {
    const normalized = normalizeConnection(config);
    if (!connections.value.find((c) => c.id === normalized.id)) {
      ephemeralConnectionIds.add(normalized.id);
      connections.value.push(normalized);
    }
    markConnectionConnected(normalized.id);
    markConnectionHealthChecked(normalized.id);
    clearConnectionError(normalized.id);
  }

  function cancelTreeNodeLoad(nodeId: string): void {
    // Supersede any in-flight loader for this node so a collapse issued while
    // the load is still running (or a loader that never resolves) cannot
    // reclaim ownership after connection recovery or re-expand the node.
    treeNodeLoads.cancelPrefix(nodeId);
    const node = findNode(treeNodes.value, nodeId) ?? findNode([...sidebarSearchDetailTables.values()], nodeId);
    if (node) node.isLoading = false;
  }

  return {
    connections,
    activeConnectionId,
    selectedTreeNodeId,
    selectedTreeNodeIds,
    selectedTreeNodeIdsSet,
    treeSelectionAnchorId,
    connectionMultiSelectActive,
    treeClipboard,
    treeNodes,
    relationalNavigationSelections,
    relationalNavigationSelection,
    setRelationalNavigationSelection,
    relationalNavigationExpandedIds,
    relationalNavigationGroups,
    projectRelationalNavigationTree,
    relationalNavigationAllowsScope,
    relationalNavigationSearchChildren,
    revealRelationalNavigationPath,
    changeRelationalNavigationSelection,
    relationalNavigationSourceNodes,
    loadRelationalNavigationGroup,
    preloadRelationalNavigation,
    initializeRelationalNavigation,
    findConnectionNode,
    removePinnedTreeNodes,
    replacePinnedTreeNode,
    removeTreeNode,
    refreshAllTree,
    reloadFromDisk,
    collapseAllTreeNodes,
    syncSidebarLayoutOnce,
    stopSidebarLayoutSync,
    refreshSidebarObjectPagination,
    refreshTreeNode,
    refreshConnectionTreeNode,
    refreshDatabaseTreeNode,
    refreshObjectListTreeNode,
    refreshTableColumnsTree,
    connectedIds,
    connectingIds,
    isConnectionClosedByUser,
    userClosedConnectionIds,
    connectionErrors,
    setConnectionError,
    clearConnectionError,
    recordConnectionError,
    markConnectionLost,
    recordConnectionLostError,
    sidebarLayout,
    connectionGroupPaths,
    connectionGroupOptions,
    selectedConnectionGroupId,
    getConfig,
    connectionStateRevision,
    isCurrentConnectionStateRevision,
    getEtcdAccessCapabilities,
    ensureEtcdAccessCapabilities,
    canWriteEtcdKey,
    connectionIdentifierQuote,
    ensureConnectionIdentifierQuote,
    databaseCompatibilityMode,
    ensureDatabaseCompatibilityMode,
    databaseCompatibilityModes,
    isTreeNodePinned,
    pinnedSidebarObjects,
    unpinSidebarObject,
    orderByPinnedTreeNodes,
    syncPinnedTreeState,
    toggleTreeNodePin,
    beginPinnedTreeNodeReorder,
    endPinnedTreeNodeReorder,
    isPinnedTreeNodeReorderTarget,
    canReorderPinnedTreeNodes,
    reorderPinnedTreeNodes,
    addConnection,
    copyConnectionsToTreeClipboard,
    pasteConnectionClipboard,
    addEphemeralConnection,
    updateConnection,
    syncMqttSavedTopics,
    updateRedisKeyGrouping,
    renameConnection,
    applyGlobalTimeouts,
    updateConnectionDatabaseInfo,
    setDefaultDatabase,
    clearDefaultDatabase,
    isDefaultDatabase,
    setDefaultSchema,
    clearDefaultSchema,
    isDefaultSchema,
    getRedisDatabaseAlias,
    setRedisDatabaseAlias,
    setVisibleDatabases,
    setVisibleDatabaseFilter,
    clearVisibleDatabases,
    ensureVisibleDatabase,
    setVisibleSchemas,
    captureSidebarSchemaRenameTarget,
    updateSidebarPreferencesAfterSchemaRename,
    updateNavigationVisibility,
    refreshNavigationPresentation,
    withMetadataLoadTimeout,
    clearVisibleSchemas,
    recordPrimaryVisibleObjectNames,
    getSidebarVisibleFilterSummary,
    removeConnection,
    removeConnections,
    editingConnectionId,
    editingVisibleSchemaDatabase,
    newConnectionGroupId,
    startEditing,
    stopEditing,
    startCreatingConnectionInGroup,
    stopCreatingConnectionInGroup,
    connect,
    repushPluginConnection,
    reopenPluginConnection,
    cancelConnecting,
    disconnect,
    hasDisconnectInFlight,
    markConnectionOffline,
    handleConnectionLivenessMessage,
    handleConnectionIdleClosed,
    markConnectionConnected,
    syncSharedConnectionState,
    metadataGenerationFor,
    disconnectAndForgetConnectionPassword,
    retirePasswordAfterChange,
    hasSessionCredential,
    closeDatabaseConnection,
    ensureConnected,
    warmConnection,
    loadConnectedConnectionRootForSidebarSearch,
    isTreeNodeChildrenLoaded,
    canUseLoadedTreeNodeToggle,
    releaseCollapsedTreeNodeChildren,
    discardFilteredTreeNodeChildren,
    restoreFilteredObjectGroupChildren,
    cancelTreeNodeLoad,
    setBeforeConnectHandler,
    initFromDisk,
    loadDatabases,
    loadSidebarDatabaseStorage,
    loadSidebarTableStorage,
    loadRedisDatabases,
    refreshRedisDbKeyCounts,
    loadEtcdRoot,
    loadZooKeeperRoot,
    loadConsulRoot,
    loadMqTenants,
    loadMqttTopics,
    loadNacosNamespaces,
    updateRedisDbKeyStats,
    loadMongoDatabases,
    loadDynamoDbTables,
    loadMilvusDatabases,
    openElasticsearchConnectionTree,
    loadElasticsearchIndices,
    loadVectorCollections,
    loadMongoCollections,
    loadSchemas,
    loadSqlServerDatabaseObjects,
    loadSqlServerLinkedServers,
    loadSqlServerLinkedServerCatalogs,
    loadSqlServerLinkedServerSchemas,
    loadDorisCatalogDatabases,
    loadDorisCatalogTables,
    loadTables,
    loadTableForLocate,
    loadObjectGroupChildren,
    loadCustomTypeChildren,
    loadPackageMembers,
    loadXuguTablespaces,
    loadXuguTypeMembers,
    loadMoreObjectGroupChildren,
    revealSidebarPagedSearchMatches,
    revealPagedDatabase,
    revealPagedSchema,
    revealPagedMongoCollection,
    revealPagedDocumentIndex,
    loadAllObjectGroupChildren,
    loadTableGroups,
    listOracleDatabaseLinks,
    refreshOracleDatabaseLinks,
    refreshNativeJobTree,
    ensureNativeJobTreeSelection,
    loadTreeNodeChildren,
    loadColumns,
    loadIndexes,
    loadForeignKeys,
    loadTriggers,
    loadConstraints,
    loadPartitions,
    loadSubpartitions,
    listCompletionTables,
    listCompletionObjects,
    listCompletionColumns,
    listCompletionColumnsByPrefix,
    listCompletionForeignKeys,
    listCompletionSchemas,
    listNavigationSchemaChoices,
    readVisibleSchemaSelection,
    listCompletionDatabases,
    getSqlServerCompletionContext,
    lookupLocalCompletionTables,
    lookupCompleteCompletionTables,
    lookupLocalCompletionObjects,
    lookupLocalCompletionColumns,
    lookupLocalCompletionColumnsByPrefix,
    lookupLocalCompletionForeignKeys,
    lookupLocalCompletionSchemas,
    lookupLocalCompletionDatabases,
    refreshCompletionTables,
    refreshCompletionObjects,
    refreshCompletionColumns,
    refreshCompletionForeignKeys,
    refreshCompletionSchemas,
    refreshCompletionDatabases,
    listElasticsearchCompletionIndices,
    listElasticsearchCompletionFields,
    listRedisCompletionKeys,
    listRedisCompletionCommandDocs,
    listMongoCompletionCollections,
    listMongoCompletionFields,
    listMongoCompletionIndexes,
    listSoqlCompletionObjects,
    listSoqlCompletionFields,
    loadSalesforceCurrentUser,
    salesforceCurrentUser,
    invalidateCompletionCache,
    invalidateCompletionTableCache,
    completionCacheRevision,
    acquireEditorCompletionCache: editorCompletionCaches.acquire,
    schemaChoiceRevision,
    invalidateMetadataCache,
    invalidateOracleTriggerLists,
    syncOracleTriggerNodeState,
    exportConnectionsToFile,
    readImportFile,
    parseConnectionsImport,
    applyConnectionsImport,
    importConnectionsFromFile,
    applyDataGripKeychainPasswords,
    lastDataGripFallbackUsernamesCount,
    lastSqlarkImportStats,
    applySidebarLayout,
    transferSource,
    schemaDiffSource,
    dataCompareSource,
    sqlFileSource,
    diagramSource,
    docsSource,
    dataDictionarySource,
    tableImportSource,
    mongoDatabaseDumpSource,
    damengDumpSource,
    oracleDatapumpSource,
    mongoImportSource,
    mongoImportCompleted,
    tableDataGenerateSource,
    fieldLineageSource,
    databaseSearchSource,
    databaseExportSource,
    sidebarSearchQuery,
    retainSidebarSearchDetailTable,
    resolveSidebarSearchDetailTable,
    findSidebarSearchDetailNode,
    clearSidebarSearchDetailTables,
    sidebarTableSearchQueries,
    sidebarTableSearchIndexInvalidation,
    sidebarTableCommentUpdate,
    sidebarTableNameFilters,
    tableNameFilterScopeKey,
    tableNameFilterForScope,
    setSidebarTableNameFilter,
    refreshTreeNodeForTableNameFilter,
    setSidebarTableSearchQuery,
    refreshSidebarTableSearch,
    loadSidebarTableSearchIndex,
    ensureSidebarTableSearchIndex,
    searchSidebarObjects,
    sidebarObjectSearchRevision,
    loadSidebarTableSearchIndexScopes,
    refreshSidebarTableSearchIndex,
    createConnectionGroup(name: string, parentGroupId?: string | null) {
      const result = createGroupOp(sidebarLayout.value, name, parentGroupId);
      updateLayoutAndRebuild(result.layout);
      return result.groupId;
    },
    renameConnectionGroup(groupId: string, name: string) {
      updateLayoutAndRebuild(renameGroupOp(sidebarLayout.value, groupId, name));
    },
    setConnectionGroupColor(groupId: string, color: string) {
      const layout = sidebarLayout.value;
      updateLayoutAndRebuild({ ...layout, groups: layout.groups.map((group) => (group.id === groupId ? { ...group, color: color || undefined } : group)) });
    },
    async deleteConnectionGroup(groupId: string) {
      await removeConnectionGroups([groupId]);
    },
    async deleteConnectionGroups(groupIds: Iterable<string>, deleteConnections = false) {
      return await removeConnectionGroups(groupIds, deleteConnections);
    },
    connectionIdsInGroups(groupIds: Iterable<string>) {
      return connectionIdsInGroupsOp(sidebarLayout.value, groupIds);
    },
    toggleConnectionGroupCollapsed(groupId: string) {
      const nextLayout = toggleGroupCollapsedOp(sidebarLayout.value, groupId);
      const nextGroup = nextLayout.groups.find((group) => group.id === groupId);
      const groupNode = findNode(treeNodes.value, groupId);
      if (groupNode && groupNode.type === "connection-group") {
        const nextExpanded = nextGroup ? !nextGroup.collapsed : !groupNode.isExpanded;
        groupNode.isExpanded = nextExpanded;
        if (!nextExpanded) {
          collapseSubtreeDescendants(groupNode);
        }
        updateLayoutWithoutRebuild(nextLayout);
        return;
      }
      updateLayoutAndRebuild(nextLayout);
    },
    expandConnectionGroups(groupIds: Iterable<string>) {
      const ids = [...new Set(groupIds)];
      if (!ids.length) return;
      const nextLayout = expandGroupsOp(sidebarLayout.value, ids);
      const groupNodes = ids.map((id) => findNode(treeNodes.value, id));
      if (groupNodes.every((node): node is TreeNode => node?.type === "connection-group")) {
        for (const groupNode of groupNodes) groupNode.isExpanded = true;
        if (nextLayout !== sidebarLayout.value) updateLayoutWithoutRebuild(nextLayout);
        return;
      }
      if (nextLayout !== sidebarLayout.value) updateLayoutAndRebuild(nextLayout);
    },
    moveConnectionToGroup(connectionId: string, groupId: string | null) {
      markSidebarLayoutPlacementsEdited([connectionId]);
      updateLayoutAndRebuild(moveConnectionToGroupOp(sidebarLayout.value, connectionId, groupId));
    },
    groupIdForConnection(connectionId: string): string | null {
      return findConnectionLocation(sidebarLayout.value, connectionId)?.groupId ?? null;
    },
    parentGroupIdForSidebarEntry(entryId: string): string | null {
      return findEntryParentGroupId(sidebarLayout.value.order, entryId) ?? null;
    },
    reorderSidebarEntry(draggedId: string, targetId: string, position: DropPosition) {
      markSidebarLayoutPlacementsEdited([draggedId]);
      updateLayoutAndRebuild(reorderEntryOp(sidebarLayout.value, draggedId, targetId, position));
    },
    reorderSidebarEntries(draggedIds: string[], targetId: string, position: DropPosition, options?: ReorderEntriesOptions) {
      markSidebarLayoutPlacementsEdited(draggedIds);
      const layout = reorderEntriesOp(sidebarLayout.value, draggedIds, targetId, position, options);
      if (layout !== sidebarLayout.value) updateLayoutAndRebuild(layout);
    },
    tableVGroupLayouts,
    updateDatabaseVGroupMember(node: TreeNode, newName?: string) {
      const scope = resolveDatabaseVGroupScope(treeNodes.value, node);
      if (!scope) return;
      const update = (entries: TableVGroupLayout["order"]): TableVGroupLayout["order"] =>
        entries.flatMap<TableVGroupLayout["order"][number]>((entry) => {
          if (entry.type === "group") return [{ ...entry, children: update(entry.children ?? []) }];
          if (entry.name !== node.database || (entry.rowType && entry.rowType !== node.type)) return [entry];
          return newName ? [{ ...entry, name: newName }] : [];
        });
      updateTableVGroupLayoutFor(scope, (layout) => ({ ...layout, order: update(layout.order) }));
    },
    resolveTableVGroupScope,
    tableVGroupLayoutFor(scope: TableVGroupScope) {
      const resolved = resolveTableVGroupScope(scope);
      return resolved ? tableVGroupLayouts.value[resolved.scopeKey] : undefined;
    },
    createTableVGroup(scope: TableVGroupScope, name: string, parentGroupId?: string | null) {
      const resolved = resolveTableVGroupScope(scope);
      if (!resolved) return null;
      const result = createTableVGroupOp(tableVGroupLayouts.value[resolved.scopeKey] ?? emptyTableVGroupLayout(), name, parentGroupId);
      updateTableVGroupLayout(resolved.scope, resolved.scopeKey, result.layout);
      return result.groupId;
    },
    renameTableVGroup(scope: TableVGroupScope, groupId: string, name: string) {
      updateTableVGroupLayoutFor(scope, (layout) => renameTableVGroupOp(layout, groupId, name));
    },
    deleteTableVGroups(scope: TableVGroupScope, groupIds: Iterable<string>) {
      updateTableVGroupLayoutFor(scope, (layout) => deleteTableVGroupsOp(layout, groupIds));
    },
    moveTableToVGroup(scope: TableVGroupScope, tableName: string, groupId: string | null, rowType?: string, placement?: DatabaseVGroupPlacement) {
      if (placement) {
        const resolved = resolveTableVGroupScope(scope);
        if (resolved?.scope.objectType !== "databases") return;
        const container = findTableVGroupContainerNode(treeNodes.value, resolved.scope);
        const source = databaseVGroupMembers(container?.children ?? []).find((node) => node.database === tableName && node.type === rowType);
        const targetScope = resolveDatabaseVGroupScope(treeNodes.value, placement.target, tableVGroupLayouts.value);
        if (!source || !container?.children || !targetScope || tableVGroupScopeKey(targetScope) !== resolved.scopeKey) return;
        updateTableVGroupLayoutFor(resolved.scope, (layout) => moveDatabaseVGroupMember(layout, source, placement, container.children!), tableName, rowType);
        return;
      }
      updateTableVGroupLayoutFor(scope, (layout) => moveTableToVGroupOp(layout, tableName, groupId, rowType), tableName, rowType);
    },
    reorderTableVGroupEntry(scope: TableVGroupScope, draggedEntryId: string, targetEntryId: string, position: TableVGroupDropPosition) {
      updateTableVGroupLayoutFor(scope, (layout) => reorderTableVGroupEntryOp(layout, draggedEntryId, targetEntryId, position));
    },
    toggleTableVGroupCollapsed(scope: TableVGroupScope, groupId: string) {
      updateTableVGroupLayoutFor(scope, (layout) => toggleTableVGroupCollapsedOp(layout, groupId));
    },
    setTableVGroupsEnabled(scope: TableVGroupScope, enabled: boolean) {
      updateTableVGroupLayoutFor(scope, (layout) => setTableVGroupsEnabledOp(layout, enabled));
    },
    tableVGroupPathForTable(scope: TableVGroupScope, tableName: string, rowType?: string) {
      const resolved = resolveTableVGroupScope(scope);
      return tableVGroupPathForTableOp(resolved ? tableVGroupLayouts.value[resolved.scopeKey] : undefined, tableName, rowType);
    },
  };
});
