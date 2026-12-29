<script setup lang="ts">
import { ref, shallowRef, computed, nextTick, watch, provide, onMounted, onUnmounted, type Component, type ComponentPublicInstance, type CSSProperties } from "vue";
import { Switch } from "@/components/ui/switch";
import { useI18n } from "vue-i18n";
import { translateBackendError } from "@/i18n/backend-errors";
import { sqlServerServerTriggersNodeId, sqlServerServerTriggerStatement } from "@/lib/database/sqlServerServerObjects";
import type { SqlServerServerTriggerInfo } from "@/types/sqlServerServerObjects";
import { executeSqlServerCreate } from "@/lib/sqlserver/executeSqlServerCreate";
import { dropLinkedServerStatement } from "@/lib/sqlserver/sqlServerLinkedServerScript";
import { testLinkedServer } from "@/lib/sqlserver/testLinkedServer";
import { ScanSearch, Search, X, ListOrdered, ArrowDownAZ, ArrowUpZA, Server, Database, FolderTree, Table2, Eye, RotateCcw, Loader2, Unplug, Pin, PinOff, ChevronRight } from "@lucide/vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { useReadOnlyUnlockStore } from "@/stores/readOnlyUnlockStore";
import { useQueryStore } from "@/stores/queryStore";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSidebarMenuPresentation } from "@/composables/useSidebarMenuPresentation";
import { useSidebarDataOpenRuntime } from "@/composables/useSidebarDataOpenRuntime";
import { useToast } from "@/composables/useToast";
import { savedSqlClipboardFileIds } from "@/lib/savedSql/savedSqlClipboard";
import { copySavedSqlFilesToSystemClipboard, isRecentFileClipboardCopy, markFileClipboardCopyHandled } from "@/lib/savedSql/savedSqlFileClipboard";
import type { ColumnInfo, ObjectSourceKind, QueryTab, TableInfo, TableNameFilter, TreeNode, TreeNodeType } from "@/types/database";
import type { ElasticsearchIndexMetadataKind } from "@/lib/backend/tauri";
import { listEventTriggers } from "@/lib/backend/api";
import { useTableStructurePeek } from "@/composables/useTableStructurePeek";
import TableStructurePeekDialog from "@/components/editor/TableStructurePeekDialog.vue";
import {
  filterLocallySearchedTables,
  filterSidebarSearchRootsByConnectionState,
  filterSidebarTree,
  filterSidebarTreeToConnectedConnections,
  findNodePathByIdentity,
  mergeSidebarRegexIndexScopes,
  narrowRemotelySearchedTables,
  qualifiedTableQueryMatchesScope,
  resolveSidebarFilterGuards,
  splitQualifiedTableQuery,
  type SidebarRegexIndexScope,
  type SidebarRegexScopeIdentity,
  localTableSearchParentTypes,
} from "@/lib/sidebar/sidebarSearchTree";
import { createSidebarHighlightMatcher, createSidebarLabelMatcher } from "@/lib/sidebar/sidebarSearch";
import { collectScopedSidebarSearchQueries, createSidebarSearchHighlightResolver } from "@/lib/sidebar/sidebarSearchHighlight";
import { filterConnectionIndexes, hideSimpleSidebarIndexes, insertConnectionIndexSearchControls } from "@/lib/sidebar/sidebarIndexSearch";
import { hideSidebarCommonColumns } from "@/lib/sidebar/sidebarCommonColumns";
import { resolveHiddenCommonColumnNames } from "@/lib/table/tableColumnTemplates";
import { tableStructureIdentifierComparisonKey } from "@/lib/table/tableStructureEditorState";
import { firstSidebarSearchMatchDataNode, hasActiveSidebarSearch } from "@/lib/sidebar/sidebarSearchEnter";
import { collectSidebarRegexIndexScopes } from "@/lib/sidebar/sidebarRegexSearchIndex";
import { createSidebarTableCommentUpdates, patchSidebarTableComments } from "@/lib/sidebar/sidebarTableCommentUpdates";
import { collectSidebarGlobalSearchIndexes, sidebarIndexedObjectGroupTypes } from "@/lib/sidebar/sidebarGlobalSearchIndex";
import { runSidebarSearchTasks } from "./sidebarSearchTaskRunner";
import { retainInactiveSidebarNodes, resolveSelectedSidebarSearchDatabase, resolveSidebarSearchDatabaseScope, restrictSidebarSearchTreeToDatabase, sidebarDatabaseSearchNodeTypes } from "@/lib/sidebar/sidebarSearchDatabaseScope";
import { useSidebarSearchIndexes } from "@/composables/useSidebarSearchIndexes";
import { useSidebarRemoteSearch } from "@/composables/useSidebarRemoteSearch";
import { collectSidebarRemoteSearchResults, mergeSidebarRemoteSearchResults, type SidebarRemoteSearchResult } from "@/lib/sidebar/sidebarRemoteSearch";
import {
  isCancelSearchShortcut,
  isCopySidebarSelectionShortcut,
  isCreateSidebarTableShortcut,
  isCreateSidebarDatabaseShortcut,
  isDisconnectSidebarConnectionShortcut,
  isEditSidebarConnectionShortcut,
  isEditSidebarTableStructureShortcut,
  isFocusSearchShortcut,
  isPasteSidebarSelectionShortcut,
  isRefreshDataShortcut,
  isViewTableDdlShortcut,
} from "@/lib/editor/keyboardShortcuts";
import { sidebarNodeSupportsDdlView } from "@/lib/sidebar/sidebarTreeDdlShortcut";
import { DEFAULT_DATABASE_TREE_LABEL, hasTreeNodeDatabaseContext } from "@/lib/sidebar/treeNodeContext";
import { invalidateObjectBrowserRowsCache } from "@/lib/table/objectBrowserRowsCache";
import { objectSourceTargetForTreeNode, packageMemberFocusForTreeNode } from "@/lib/sidebar/treeNodeClick";
import { exactOracleTriggerNodeMetadata } from "@/lib/database/oracleTriggerIdentity";
import { supportsTypeObjectSource } from "@/lib/database/databaseObjectCapabilities";
import { copyToClipboard } from "@/lib/common/clipboard";
import { connectionPasteTargetGroupId, copySelectedConnectionsToClipboards, selectedConnectionDisconnectTargets, selectedConnectionEditTarget } from "@/lib/sidebar/sidebarConnectionSelection";
import { formatSidebarTableCopyText } from "@/lib/sidebar/sidebarTableNameCopy";
import { pruneTreeSelectionToVisibleNodeIds } from "@/lib/sidebar/sidebarTreeSelection";
import { sidebarUserAdminVisibility } from "@/lib/sidebar/sidebarUserAdminVisibility";
import { isEditableSidebarTypeSearchTarget, sidebarTypeSearchNextQuery } from "@/lib/sidebar/sidebarTypeSearch";
import { isInternalDorisCatalog, supportsObjectBrowserTreeNode, usesTreeSchemaMode } from "@/lib/database/databaseFeatureSupport";
import { pinnedTreeNodeIdentityMatches, treeNodePinIdentity, type PinnedTreeNodeIdentity } from "@/lib/app/pinnedItems";
import { connectionObjectTreeNodeSchema, connectionShouldDiscoverJdbcSchemas, connectionUsesConnectionRootSchemaMode, connectionUsesDatabaseObjectTreeMode, effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import {
  activeTabSidebarTarget,
  expandSidebarLocatePath,
  findSidebarConnectionNode,
  findSidebarNodeForActiveTab,
  findSidebarNodeForTarget,
  findNodePathForTarget,
  findSidebarNodePath,
  scrollTopForSidebarNode,
  ActiveTabSidebarRevealTracker,
  type ActiveTabSidebarTarget,
  type SidebarNodeScrollAlign,
} from "@/lib/sidebar/sidebarActiveTabTarget";
import { normalizeLocateCandidate, queryContextTargetFromCandidate, queryCursorTableCandidate, resolveConnectionRootLocateSchema, resolveLoadedLocateTarget, sidebarLocateSchema, type QueryCursorTableCandidate } from "@/lib/sql/queryCursorTableTarget";
import { createFlatTreeIndex, flatTreeRowsChanged, getSidebarTreeRowHeight, SIDEBAR_TREE_PRERENDER_COUNT, SIDEBAR_TREE_SCROLL_BUFFER, SIDEBAR_TREE_VIRTUALIZE_HYSTERESIS, SIDEBAR_TREE_VIRTUALIZE_THRESHOLD, flattenTree, shouldVirtualizeFlatTree, type FlatTreeNode } from "@/composables/useFlatTree";
import { sidebarTreeIconSize } from "@/lib/sidebar/connectionBadge";
import { sidebarTreeContextKey } from "@/lib/sidebar/sidebarTreeContext";
import { createSidebarTreeRuntime, sidebarTreeRuntimeKey, type SidebarTreeRuntimeHostInstance } from "@/lib/sidebar/sidebarTreeRuntime";
import { createSidebarPasteHandlerRegistry } from "@/lib/sidebar/sidebarPasteHandlerRegistry";
import { insertSidebarTableSearchControls, isSidebarTableSearchControlNode, parentHasSearchableTableList, resolveLocalTableSearchParent, sidebarSearchableObjectGroupTypes, tableSearchControlId } from "@/lib/sidebar/sidebarTableSearchControl";
import { createSidebarTableSearchDebouncer, scheduleExclusiveSidebarTableSearchDebounce } from "@/lib/sidebar/sidebarTableSearchIndex";
import TreeItem from "./TreeItem.vue";
import ProductionContextBadge from "@/components/common/ProductionContextBadge.vue";
import { isSidebarProductionContainer, showSidebarRowProductionBadge, showSidebarStickyProductionBadge } from "@/lib/sidebar/sidebarProductionBadge";
import { resolvePlainStickyContainerIndex } from "@/lib/sidebar/sidebarStickyProductionContext";
import ActiveConnectionFilterButton from "./ActiveConnectionFilterButton.vue";
import SidebarListOptionsIcon from "./SidebarListOptionsIcon.vue";
import SidebarLocateButton from "./SidebarLocateButton.vue";
import { useObjectQuickLocate } from "@/composables/useObjectQuickLocate";
import SidebarRegexToggleButton from "./SidebarRegexToggleButton.vue";
import SidebarTreeRuntimeHost from "./SidebarTreeRuntimeHost.vue";
import SidebarTreeItemDialogs from "./SidebarTreeItemDialogs.vue";
import SidebarTableVGroupDialog from "./SidebarTableVGroupDialog.vue";
import InstallExtensionDialog from "@/components/objects/InstallExtensionDialog.vue";
import ExtensionDetailsDialog from "@/components/objects/ExtensionDetailsDialog.vue";
import EventTriggerDetailsDialog from "@/components/objects/EventTriggerDetailsDialog.vue";
import SqlServerServerTriggerDialog from "@/components/objects/SqlServerServerTriggerDialog.vue";
import SqlServerLinkedServerDialog from "@/components/sqlserver/SqlServerLinkedServerDialog.vue";
import SqlServerLinkedServerPropertiesDialog from "@/components/sqlserver/SqlServerLinkedServerPropertiesDialog.vue";
import SqlServerServerObjectDropDialog from "@/components/sqlserver/SqlServerServerObjectDropDialog.vue";
import OracleDatabaseLinksDialog from "@/components/objects/OracleDatabaseLinksDialog.vue";
import { RecycleScroller } from "vue-virtual-scroller";
import "vue-virtual-scroller/dist/vue-virtual-scroller.css";
import LightDropdown from "@/components/ui/LightDropdown.vue";
import { parseSidebarObjectNameFilterScopeKey } from "@/lib/sidebar/sidebarObjectNameFilter";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import { cancelPendingSidebarDataOpen, runSidebarDataOpenImmediately, type SidebarDataOpenRequest } from "@/lib/sidebar/sidebarDataOpenCoordinator";
import CustomContextMenu, { type ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { codeMirrorSqlDialect } from "@/lib/database/jdbcDialect";
import { sqlFormatDialectForDbType } from "@/lib/sql/sqlFormatter";
import { createSidebarActionTarget, findSidebarActionTarget, matchesSidebarActionTarget, type SidebarActionRequest, type SidebarActionTarget } from "@/lib/sidebar/sidebarActionTarget";
import { syncSidebarTreeNodeExpansion } from "@/lib/sidebar/sidebarTreeExpansion";
import { openSidebarDangerDialog } from "@/lib/sidebar/sidebarDangerDialog";
import { resetSidebarTreeDialogState } from "./sidebarTreeDialogState";
import type { OracleTriggerSqlBinding } from "@/lib/database/oracleTriggerSql";
import {
  SidebarDatabaseDdlDialog,
  SidebarDdlViewDialog,
  SidebarElasticsearchCreateIndexDialog,
  SidebarElasticsearchIndexMetadataDialog,
  SidebarObjectSourceDialog,
  SidebarPostgresSequenceDialog,
  SidebarSundbSequenceDialog,
  SidebarProcedureExecutionDialog,
  SidebarVisibleDatabasesDialog,
  SidebarVisibleNacosNamespacesDialog,
  SidebarVisibleSchemasDialog,
} from "./sidebarAsyncDialogs";
import { sortConnectionListForDisplay } from "@/lib/sidebar/connectionListSort";
import { connectionEndpointUserLabel } from "@/lib/connection/connectionPresentation";
import { mysqlDataCharsetEnabled } from "@/lib/connection/mysqlDataCharset";
import { orderSidebarConnectionUtilitiesForDisplay } from "@/lib/sidebar/sidebarNodeOrdering";
import { sidebarDisplayTableName } from "@/lib/sidebar/sidebarTableNameDisplay";
import { refreshSidebarDatabaseAliases } from "@/lib/sidebar/sidebarDatabaseAlias";
import { sidebarTreeDisplayLabel, sidebarTreeSecondaryValue } from "@/lib/sidebar/sidebarTreeLabel";
import { canTreeNodePin, sidebarPinnedActionSlotWidthPx, alignedSidebarCommentLabelWidths, isSidebarCommentAlignableNode, sidebarTreeNaturalContentWidth, sidebarTreeCommentBelowName, sidebarTreeNodeComment, usesFullWidthTreeLabel } from "@/lib/sidebar/sidebarTreeItemLayout";
import { sidebarHorizontalWheelDelta } from "@/lib/sidebar/sidebarScrollbar";
import { formatSidebarObjectStorage, sidebarTableStorageScopes, supportsSidebarTableStorage } from "@/lib/sidebar/sidebarDatabaseStorage";
import { sidebarScrollbarGeometry as calculateSidebarScrollbarGeometry } from "@/lib/sidebar/sidebarScrollbar";
import { captureSidebarTreeScrollSnapshot, isSidebarVirtualScrollerReady, resolveSidebarTreeRestoredScrollTop, type SidebarTreeScrollSnapshot } from "@/lib/sidebar/sidebarTreeScrollAnchor";
import { createSidebarLayoutMonitor, type SidebarExpandedConnectionInfo } from "@/lib/sidebar/sidebarLayoutMonitor";
import { disconnectSidebarConnections, sidebarDisconnectToast } from "@/lib/sidebar/sidebarConnectionDisconnect";
import { compileSearchRegex } from "@/lib/common/searchPattern";
import ObjectSearchHistory from "@/components/ui/ObjectSearchHistory.vue";
import type { ObjectDependencyTarget, ObjectDetailsSection } from "@/lib/database/objectDependencyDetails";
import type { SqlObjectNavigationTarget } from "@/lib/sql/sqlNavigation";

const { t, locale } = useI18n();
const store = useConnectionStore();
const unlockStore = useReadOnlyUnlockStore();
const queryStore = useQueryStore();
const savedSqlStore = useSavedSqlStore();
const settingsStore = useSettingsStore();
const connectionIndexSearchQueries = ref<Record<string, string>>({});
const indexSearchConnectionIds = computed(() => new Set(store.connections.filter((connection) => connection.db_type === "elasticsearch" || connection.db_type === "easysearch").map((connection) => connection.id)));
const { toast } = useToast();
const searchQuery = ref("");
const searchHistory = ref<InstanceType<typeof ObjectSearchHistory>>();
const deferredSearchQuery = ref("");
const regexMode = ref(false);
// The saved preference applies to both the top search and database-inline table
// searches (local and remote). Top-search regex mode still overrides plain text
// without overwriting the saved preference.
const searchMatchMode = computed(() => settingsStore.editorSettings.sidebarSearchMatchMode);
store.sidebarSearchQuery = "";
const showConnectedConnectionsOnly = ref(false);
const pinnedObjectsOpen = ref(false);
const openingPinnedObjectKey = ref<string | null>(null);
const { openData: openPinnedTableData } = useSidebarDataOpenRuntime();
const pinnedSidebarItems = computed(() =>
  store.pinnedSidebarObjects.flatMap(({ key, entry }) => {
    const config = store.getConfig(entry.connectionId);
    if (!config || (showConnectedConnectionsOnly.value && !store.connectedIds.has(entry.connectionId))) return [];
    const context = [config.name, entry.catalog, entry.type === "table" ? entry.database : "", entry.schema].filter(Boolean).join(" · ");
    return [{ key, entry, context }];
  }),
);
const isDisconnectingAllActiveConnections = ref(false);
const searchInputRef = ref<HTMLInputElement>();
const rootRef = ref<HTMLElement>();
const sidebarTreeRowHeight = computed(() => getSidebarTreeRowHeight(settingsStore.editorSettings.sidebarDensity));
const sidebarRootStyle = computed<Record<string, string>>(() => ({
  fontSize: `${settingsStore.editorSettings.sidebarFontSize}px`,
  "--sidebar-tree-row-height": `${sidebarTreeRowHeight.value}px`,
}));
const pointerInsideTree = ref(false);
const treeScrollerRef = ref<InstanceType<typeof RecycleScroller> | null>(null);
const plainTreeScrollerRef = ref<HTMLElement | null>(null);
const treeScrollShellRef = ref<HTMLElement | null>(null);
const sidebarScrollbarTrackRef = ref<HTMLElement | null>(null);
const sidebarHorizontalScrollbarTrackRef = ref<HTMLElement | null>(null);
const sidebarContextMenuRef = ref<InstanceType<typeof CustomContextMenu> | null>(null);
const sidebarContextMenuItems = shallowRef<ContextMenuItem[]>([]);
const { presentMenu, SidebarMenuPreferencesDialog, sidebarMenuPreferencesOpen, sidebarMenuPreferences } = useSidebarMenuPresentation();
const emit = defineEmits<{
  "open-settings": [initialTab: string];
  "open-connection-settings": [connectionId: string];
  "add-to-ai": [nodes: TreeNode | TreeNode[]];
  "open-dependency-object": [context: ObjectDependencyTarget, target: SqlObjectNavigationTarget];
}>();

const sidebarContextMenuTarget = shallowRef<SidebarActionTarget | null>(null);
const sidebarTreeItemDialogController = ref<Record<string, any> | null>(null);
const sidebarInstallExtensionTarget = ref<TreeNode | null>(null);
const sidebarInstallExtensionDialogRef = ref<InstanceType<typeof InstallExtensionDialog> | null>(null);
const sidebarExtensionDetailsTarget = ref<TreeNode | null>(null);
const sidebarExtensionDetailsDialogRef = ref<InstanceType<typeof ExtensionDetailsDialog> | null>(null);
const sidebarEventTriggerDetailsTarget = ref<TreeNode | null>(null);
const sidebarServerTriggerTarget = ref<TreeNode | null>(null);
const sidebarServerTriggerOpen = ref(false);
const sidebarLinkedServerConnectionId = ref("");
const sidebarLinkedServerName = ref<string>();
const sidebarLinkedServerOpen = ref(false);
const sidebarServerObjectDrop = ref<Omit<InstanceType<typeof SqlServerServerObjectDropDialog>["$props"], "open" | "onUpdate:open"> | null>(null);
const sidebarServerObjectDropOpen = ref(false);
const sidebarEventTriggerDetailsDialogRef = ref<InstanceType<typeof EventTriggerDetailsDialog> | null>(null);
const sidebarTreeRuntimeHostRef = ref<SidebarTreeRuntimeHostInstance | null>(null);
const sidebarTreeRuntime = createSidebarTreeRuntime();
const sidebarTreeRuntimeInitialNode: TreeNode = { id: "__sidebar-runtime__", label: "", type: "connection-group" };
const sidebarDdlTarget = ref<TreeNode | null>(null);
const sidebarDdlOpen = ref(false);
const sidebarDatabaseDdlTarget = ref<TreeNode | null>(null);
const sidebarDatabaseDdlOpen = ref(false);
const { target: sidebarStructureTarget, columns: sidebarStructureColumns, loading: sidebarStructureLoading, error: sidebarStructureError, open: openSidebarStructurePeekState, close: closeSidebarStructurePeek } = useTableStructurePeek();
const createIndexConnectionId = ref<string | null>(null);
const sidebarElasticsearchIndexMetadataTarget = ref<{ node: TreeNode; kind: ElasticsearchIndexMetadataKind } | null>(null);
const sidebarElasticsearchIndexMetadataOpen = ref(false);
const sidebarObjectSourceTarget = ref<{ node: TreeNode; initialEditing: boolean; initialSection?: ObjectDetailsSection; createTrigger?: SidebarActionRequest<OracleTriggerSqlBinding> } | null>(null);
const sidebarObjectSourceOpen = ref(false);
const sundbSequence = shallowRef<{ node: TreeNode; ddl: boolean }>();
const sidebarPostgresSequenceTarget = ref<TreeNode | null>(null);
const sidebarPostgresSequenceOpen = ref(false);
const sidebarPostgresSequenceFallback = shallowRef<() => void>();
const sidebarProcedureTarget = ref<TreeNode | null>(null);
const sidebarProcedureOpen = ref(false);
const sidebarOracleDatabaseLinksTarget = shallowRef<{ connectionId: string; database: string; name?: string; owner?: string } | null>(null);
const sidebarVisibleDatabasesTarget = ref<TreeNode | null>(null);
const sidebarVisibleDatabasesOpen = ref(false);
const sidebarVisibleSchemasTarget = ref<TreeNode | null>(null);
const sidebarVisibleSchemasOpen = ref(false);
const sidebarVisibleNacosNamespacesTarget = ref<TreeNode | null>(null);
const sidebarVisibleNacosNamespacesOpen = ref(false);
const sidebarTableNameFilterTarget = ref<TreeNode | null>(null);
const sidebarTableNameFilterOpen = ref(false);
const tableNameFilterIncludeDraft = ref("");
const tableNameFilterExcludeDraft = ref("");
let sidebarActionGeneration = 0;
const sidebarDdlDatabaseType = computed(() => {
  const connectionId = sidebarDdlTarget.value?.connectionId;
  return connectionId ? effectiveDatabaseTypeForConnection(store.getConfig(connectionId)) : undefined;
});
const sidebarStructureDatabaseType = computed(() => {
  const connectionId = sidebarStructureTarget.value?.connectionId;
  return connectionId ? effectiveDatabaseTypeForConnection(store.getConfig(connectionId)) : undefined;
});
const sidebarObjectSourceResolvedTarget = computed(() => (sidebarObjectSourceTarget.value ? objectSourceTargetForTreeNode(sidebarObjectSourceTarget.value.node) : null));
const sidebarObjectSourceFocusMember = computed(() => (sidebarObjectSourceTarget.value ? packageMemberFocusForTreeNode(sidebarObjectSourceTarget.value.node) : null));
const sidebarObjectSourceType = computed(() => sidebarObjectSourceResolvedTarget.value?.objectType ?? null);
const sidebarObjectSourceDatabaseType = computed(() => {
  const connectionId = sidebarObjectSourceTarget.value?.node.connectionId;
  return connectionId ? effectiveDatabaseTypeForConnection(store.getConfig(connectionId)) : undefined;
});
const sidebarObjectSourceDialect = computed(() => codeMirrorSqlDialect(sidebarObjectSourceDatabaseType.value));
const sidebarObjectSourceFormatDialect = computed(() => sqlFormatDialectForDbType(sidebarObjectSourceDatabaseType.value));
type SearchScope = "connection" | "database" | "schema" | "table" | "view";
const selectedSearchScopes = ref<SearchScope[]>([]);
const searchOnlySelectedDatabase = ref(false);
const searchOnlyExpandedBranches = ref(false);
const selectedSearchDatabase = computed(() => {
  if (!store.selectedTreeNodeId || store.connectionMultiSelectActive || store.selectedTreeNodeIds.length > 1) return undefined;
  const database = resolveSelectedSidebarSearchDatabase(store.treeNodes, store.selectedTreeNodeId);
  return database?.connectionId && database.database != null ? database : undefined;
});
const activeSearchDatabase = computed(() => (searchOnlySelectedDatabase.value ? selectedSearchDatabase.value : undefined));
watch(selectedSearchDatabase, (database) => {
  if (!database) searchOnlySelectedDatabase.value = false;
});
const keepInactiveVisible = ref(false);
const searchCollapsedIds = ref<Set<string>>(new Set());
const searchExpandedIds = ref<Set<string>>(new Set());
let searchTimer: number | undefined;
const remoteTableSearchDebouncer = createSidebarTableSearchDebouncer();
// Local-mode table searches debounce like remote ones: rapid typing coalesces
// into a single index load/build instead of one full build per keystroke.
const localTableSearchDebouncer = createSidebarTableSearchDebouncer();
const tableSearchFocusRestoreTokens = new Map<string, number>();
let tableSearchFocusRestoreTokenSeq = 0;
let latestTableSearchInteractionParentId: string | null = null;
let latestTableSearchInteractionId = 0;
let tableSearchInteractionIdSeq = 0;
let localTableSearchFocusPending = false;

type TableSearchSelection = {
  start: number;
  end: number;
  direction: "forward" | "backward" | "none";
};

type TableSearchFocusRestore = {
  interactionId: number;
  parentNodeId: string;
  shouldRestoreFocus: boolean;
  selection: TableSearchSelection | null;
};

function resetSearchExpandedIdsForQueryChange(value: string, previousValue: string) {
  const normalized = regexMode.value ? value.trim() : value.trim().toLowerCase();
  const previousNormalized = regexMode.value ? previousValue.trim() : previousValue.trim().toLowerCase();
  if (!normalized || normalized !== previousNormalized) searchExpandedIds.value = new Set();
  // Once the unfiltered tree is back, its live expansion should control the
  // next search's navigation paths. A type-only projection still needs its folds.
  if (!normalized && !selectedSearchScopes.value.length) searchCollapsedIds.value = new Set();
}

watch(
  searchQuery,
  (value, previousValue) => {
    const normalized = regexMode.value ? value.trim() : value.trim().toLowerCase();
    window.clearTimeout(searchTimer);
    resetSearchExpandedIdsForQueryChange(value, previousValue);

    if (!normalized) {
      deferredSearchQuery.value = "";
      return;
    }

    searchTimer = window.setTimeout(() => {
      deferredSearchQuery.value = normalized;
    }, 300);
  },
  { flush: "sync" },
);

watch(regexMode, (enabled) => {
  window.clearTimeout(searchTimer);
  searchTimer = undefined;
  // Re-evaluate immediately so a pending ordinary-search debounce cannot
  // overwrite a case-sensitive regular expression after the mode changes.
  deferredSearchQuery.value = enabled ? searchQuery.value.trim() : searchQuery.value.trim().toLowerCase();
});

watch(
  [showConnectedConnectionsOnly, () => store.connectedIds.size],
  ([showConnectedOnly, activeConnectionCount]) => {
    if (showConnectedOnly && activeConnectionCount === 0) showConnectedConnectionsOnly.value = false;
  },
  { flush: "sync" },
);

async function disconnectAllActiveConnections() {
  if (isDisconnectingAllActiveConnections.value) return;
  const connectionIds = [...store.connectedIds];
  if (!connectionIds.length) {
    showConnectedConnectionsOnly.value = false;
    return;
  }

  isDisconnectingAllActiveConnections.value = true;
  try {
    const result = await disconnectSidebarConnections(connectionIds, (connectionId) => store.disconnect(connectionId));
    const message = sidebarDisconnectToast(result, connectionIds.length, (connectionId) => store.getConfig(connectionId)?.name || connectionId);
    toast(t(message.key, message.values), message.timeout);
  } finally {
    isDisconnectingAllActiveConnections.value = false;
    if (store.connectedIds.size === 0) showConnectedConnectionsOnly.value = false;
  }
}

watch(
  () => settingsStore.editorSettings.sidebarTableSearchEnabled,
  (enabled) => {
    if (enabled) return;
    const parentNodeIds = Object.keys(store.sidebarTableSearchQueries);
    if (parentNodeIds.length === 0) return;

    for (const parentNodeId of parentNodeIds) {
      remoteTableSearchDebouncer.cancel(parentNodeId);
      localTableSearchDebouncer.cancel(parentNodeId);
      tableSearchFocusRestoreTokens.delete(parentNodeId);
      store.setSidebarTableSearchQuery(parentNodeId, "");
    }
    latestTableSearchInteractionParentId = null;
    latestTableSearchInteractionId = 0;
    void Promise.all(parentNodeIds.map((parentNodeId) => store.refreshSidebarTableSearch(parentNodeId))).catch(() => {});
  },
);

const sidebarFilterGuards = computed(() => resolveSidebarFilterGuards(showConnectedConnectionsOnly.value, searchQuery.value, hasSearchScopeFilter.value));
// Connected-only filtering changes only root visibility, so descendant-local
// features stay available while operations requiring the full root list pause.
const isTreeSearchFiltering = computed(() => sidebarFilterGuards.value.isTreeSearchFiltering);
const isRootListPartial = computed(() => sidebarFilterGuards.value.isRootListPartial);
// 全局搜索过滤中同样展示局部表搜索框（#15148）：局部查询与全局过滤在
// filteredNodes 里本就叠加生效，过滤中隐藏输入框只会让用户无法在搜索
// 结果的子树里继续缩小范围。
function shouldRenderSidebarTableSearchControls(): boolean {
  return settingsStore.editorSettings.sidebarTableSearchEnabled;
}

const SEARCH_SCOPE_TO_NODE_TYPES: Record<SearchScope, TreeNodeType[]> = {
  connection: ["connection"],
  database: [...sidebarDatabaseSearchNodeTypes],
  schema: ["schema"],
  table: ["table", "mongo-collection", "mongo-bucket", "dynamodb-table", "vector-collection", "elasticsearch-index"],
  view: ["view"],
};

// Sticky-row container types. When browsing a large number of children (e.g.
// hundreds of tables) under one of these and scrolling down, the row is kept
// pinned at the top so the active container stays identifiable and can be
// collapsed with one click.
//
// Database-level containers are always preferred. Schema is only a fallback,
// used when the upward path has NO database-level ancestor at all: Dameng /
// Oracle / oceanbase-oracle expose `connection -> schema -> tables` (no database
// node, via connectionUsesVisibleSchemaFilter). For Postgres/SQLServer, whose
// tree is `connection -> database -> schema -> tables`, the sticky walk prefers
// the database node, so schema never shadows it.
const DATABASE_LEVEL_TYPES = new Set<TreeNodeType>(SEARCH_SCOPE_TO_NODE_TYPES.database);
const SCHEMA_LEVEL_TYPES = new Set<TreeNodeType>(["schema"]);

const searchScopeOptions = computed(() => {
  return [
    { scope: "connection", label: t("sidebar.searchScopeConnection"), icon: Server },
    { scope: "database", label: t("sidebar.searchScopeDatabase"), icon: Database },
    { scope: "schema", label: t("sidebar.searchScopeSchema"), icon: FolderTree },
    { scope: "table", label: t("sidebar.searchScopeTable"), icon: Table2 },
    { scope: "view", label: t("sidebar.searchScopeView"), icon: Eye },
  ] as const satisfies ReadonlyArray<{ scope: SearchScope; label: string; icon: Component }>;
});
const connectionListSortMenuItems = computed(() => [
  { value: "manual", label: t("sidebar.sortConnectionsManual"), icon: ListOrdered },
  { value: "asc", label: t("sidebar.sortConnectionsAscending"), icon: ArrowDownAZ },
  { value: "desc", label: t("sidebar.sortConnectionsDescending"), icon: ArrowUpZA },
]);

const isConnectionListAlphabeticallySorted = computed(() => settingsStore.editorSettings.sidebarConnectionSortMode !== "manual");
const sidebarListOptionsLabel = computed(() => [t("sidebar.listOptions"), settingsStore.editorSettings.sidebarGlobalSearchLocal ? t("sidebar.globalLocalSearch") : t("settings.searchSettings")].join(" · "));
const sidebarListOptionItems = computed(() => [
  {
    value: "local-search",
    label: t("sidebar.globalLocalSearch"),
    tooltip: t("sidebar.globalLocalSearchTooltip"),
    role: "menuitemcheckbox" as const,
    groupLabel: t("settings.searchSettings"),
    disabled: regexMode.value || searchOnlyExpandedBranches.value,
  },
  {
    value: "opened-databases",
    label: t("settings.sidebarSearchOpenedDatabasesOnly"),
    role: "menuitemcheckbox" as const,
    disabled: searchOnlyExpandedBranches.value || regexMode.value || settingsStore.editorSettings.sidebarGlobalSearchLocal,
  },
  {
    value: "keep-inactive",
    label: t("sidebar.keepInactiveVisible"),
    role: "menuitemcheckbox" as const,
    disabled: !!activeSearchDatabase.value,
  },
  {
    value: "selected-database",
    label: t("sidebar.searchSelectedDatabaseOnly"),
    role: "menuitemcheckbox" as const,
    disabled: !selectedSearchDatabase.value && !searchOnlySelectedDatabase.value,
  },
  {
    value: "expanded-branches",
    label: t("sidebar.searchExpandedBranchesOnly"),
    role: "menuitemcheckbox" as const,
  },
  ...(["fuzzy", "contains", "exact"] as const).map((mode, index) => ({
    value: `match:${mode}`,
    label: t(mode === "fuzzy" ? "sidebar.searchMatchModeFuzzy" : mode === "exact" ? "sidebar.searchMatchModeExact" : "sidebar.searchMatchModeContains"),
    separatorBefore: index === 0,
    groupLabel: index === 0 ? t("sidebar.searchMatchMode") : undefined,
    tooltip: t(mode === "exact" ? "sidebar.searchMatchModeExact" : "sidebar.searchMatchModeTooltip"),
    role: "menuitemradio" as const,
    disabled: regexMode.value,
  })),
  ...connectionListSortMenuItems.value.map((item, index) => ({
    ...item,
    value: `sort:${item.value}`,
    role: "menuitemradio" as const,
    separatorBefore: index === 0,
    groupLabel: index === 0 ? t("sidebar.sortConnections") : undefined,
  })),
  ...searchScopeOptions.value.map((item, index) => ({
    value: `scope:${item.scope}`,
    role: "menuitemcheckbox" as const,
    label: item.label,
    icon: item.icon,
    separatorBefore: index === 0,
    groupLabel: index === 0 ? t("sidebar.filterByType") : undefined,
  })),
  ...(hasSearchScopeFilter.value
    ? [
        {
          value: "clear-scopes",
          label: t("sidebar.clearFilter"),
          icon: RotateCcw,
          separatorBefore: true,
        },
      ]
    : []),
]);
const selectedSidebarListOptions = computed(() => [
  `match:${searchMatchMode.value}`,
  `sort:${settingsStore.editorSettings.sidebarConnectionSortMode}`,
  ...selectedSearchScopes.value.map((scope) => `scope:${scope}`),
  ...(settingsStore.editorSettings.sidebarGlobalSearchLocal ? ["local-search"] : []),
  ...(settingsStore.editorSettings.sidebarSearchOpenedDatabasesOnly && !activeSearchDatabase.value && !searchOnlyExpandedBranches.value && !settingsStore.editorSettings.sidebarGlobalSearchLocal ? ["opened-databases"] : []),
  ...(searchOnlySelectedDatabase.value ? ["selected-database"] : []),
  ...(searchOnlyExpandedBranches.value ? ["expanded-branches"] : []),
]);
const hasCustomSidebarListOptions = computed(() => settingsStore.editorSettings.sidebarGlobalSearchLocal || isConnectionListAlphabeticallySorted.value || hasSearchScopeFilter.value || !!activeSearchDatabase.value || searchOnlyExpandedBranches.value);

function updateConnectionListSortMode(mode: string) {
  if (mode === "manual" || mode === "asc" || mode === "desc") {
    settingsStore.updateEditorSettings({ sidebarConnectionSortMode: mode });
  }
}

const hasSearchScopeFilter = computed(() => selectedSearchScopes.value.length > 0);
const searchableNodeTypes = computed<Set<TreeNodeType> | undefined>(() => {
  if (!hasSearchScopeFilter.value) return undefined;
  const types = new Set<TreeNodeType>();
  for (const scope of selectedSearchScopes.value) {
    for (const nodeType of SEARCH_SCOPE_TO_NODE_TYPES[scope]) {
      types.add(nodeType);
    }
  }
  return types;
});

function toggleSearchScope(scope: SearchScope) {
  const idx = selectedSearchScopes.value.indexOf(scope);
  if (idx >= 0) {
    selectedSearchScopes.value.splice(idx, 1);
  } else {
    selectedSearchScopes.value.push(scope);
  }
}

function selectSidebarListOption(value: string) {
  if (value === "local-search") {
    if (!regexMode.value && !searchOnlyExpandedBranches.value) settingsStore.updateEditorSettings({ sidebarGlobalSearchLocal: !settingsStore.editorSettings.sidebarGlobalSearchLocal });
    return;
  }
  if (value === "expanded-branches") {
    searchOnlyExpandedBranches.value = !searchOnlyExpandedBranches.value;
    return;
  }
  if (value === "selected-database") {
    if (selectedSearchDatabase.value || searchOnlySelectedDatabase.value) searchOnlySelectedDatabase.value = !searchOnlySelectedDatabase.value;
    return;
  }
  if (value === "opened-databases") {
    if (!searchOnlyExpandedBranches.value && !regexMode.value && !settingsStore.editorSettings.sidebarGlobalSearchLocal) {
      const enabled = !!activeSearchDatabase.value || !settingsStore.editorSettings.sidebarSearchOpenedDatabasesOnly;
      searchOnlySelectedDatabase.value = false;
      settingsStore.updateEditorSettings({ sidebarSearchOpenedDatabasesOnly: enabled });
    }
    return;
  }
  if (value === "keep-inactive") {
    if (!activeSearchDatabase.value) keepInactiveVisible.value = !keepInactiveVisible.value;
    return;
  }
  if (value === "match:fuzzy" || value === "match:contains" || value === "match:exact") {
    if (!regexMode.value) settingsStore.updateEditorSettings({ sidebarSearchMatchMode: value === "match:exact" ? "exact" : value === "match:contains" ? "contains" : "fuzzy" });
    return;
  }
  if (value.startsWith("sort:")) {
    updateConnectionListSortMode(value.slice("sort:".length));
    return;
  }
  if (value.startsWith("scope:")) {
    toggleSearchScope(value.slice("scope:".length) as SearchScope);
    return;
  }
  if (value === "clear-scopes") clearSearchScopeFilter();
}

function clearSearchScopeFilter() {
  selectedSearchScopes.value = [];
}

function scheduleSidebarTableSearchRefresh(parentNodeId: string, options?: { focusRestore?: TableSearchFocusRestore }) {
  const restoreToken = options?.focusRestore?.shouldRestoreFocus ? ++tableSearchFocusRestoreTokenSeq : 0;
  if (restoreToken) {
    tableSearchFocusRestoreTokens.clear();
    tableSearchFocusRestoreTokens.set(parentNodeId, restoreToken);
  }
  scheduleExclusiveSidebarTableSearchDebounce(parentNodeId, remoteTableSearchDebouncer, localTableSearchDebouncer, () => {
    void store.refreshSidebarTableSearch(parentNodeId).then(() => {
      if (!restoreToken) return;
      if (tableSearchFocusRestoreTokens.get(parentNodeId) !== restoreToken) return;
      tableSearchFocusRestoreTokens.delete(parentNodeId);
      const focusRestore = options?.focusRestore;
      if (!focusRestore || !isCurrentTableSearchInteraction(focusRestore)) return;
      restoreTableSearchInput(focusRestore);
    });
  });
}

function captureTableSearchFocus(parentNodeId: string): TableSearchFocusRestore {
  const interactionId = ++tableSearchInteractionIdSeq;
  const active = document.activeElement;
  const isActiveSearchInput = active instanceof HTMLInputElement && active.dataset.sidebarTableSearchParentId === parentNodeId;

  return {
    interactionId,
    parentNodeId,
    shouldRestoreFocus: isActiveSearchInput,
    selection: isActiveSearchInput
      ? {
          start: active.selectionStart ?? active.value.length,
          end: active.selectionEnd ?? active.value.length,
          direction: active.selectionDirection ?? "none",
        }
      : null,
  };
}

function isCurrentTableSearchInteraction(focusRestore: TableSearchFocusRestore): boolean {
  return latestTableSearchInteractionParentId === focusRestore.parentNodeId && latestTableSearchInteractionId === focusRestore.interactionId;
}

function restoreTableSearchInput(focusRestore: TableSearchFocusRestore) {
  void nextTick(async () => {
    if (!isCurrentTableSearchInteraction(focusRestore) || !focusRestore.shouldRestoreFocus) return;
    const root = rootRef.value;
    if (!root) return;
    const active = document.activeElement;
    if (active !== document.body && !(active instanceof HTMLInputElement && active.dataset.sidebarTableSearchParentId === focusRestore.parentNodeId)) return;

    // Filtering can move the old scroll position into another database/schema.
    // Reveal the edited scope before looking for its input: the original row
    // may not even be mounted in the virtual renderer at the old position.
    const connectionHeaderHeight = root.querySelector(".sticky-connection-header")?.getBoundingClientRect().height ?? 0;
    const headerClearance = Number.parseFloat(String(stickyHeaderStyle.value["--sticky-header-clearance"] ?? "Infinity"));
    const pinnedSearchIsVisible = stickyTableSearchNode.value?.node.tableSearchParentId === focusRestore.parentNodeId && headerClearance >= connectionHeaderHeight;
    const searchIndex = flatNodes.value.findIndex(({ node }) => isSidebarTableSearchControlNode(node) && node.tableSearchParentId === focusRestore.parentNodeId);
    if (searchIndex < 0) return;
    const scroller = currentTreeScroller();
    if (!pinnedSearchIsVisible && scroller) {
      scroller.scrollTop = scrollTopForSidebarNode({
        index: searchIndex,
        currentScrollTop: scroller.scrollTop,
        viewportHeight: scroller.clientHeight,
        scrollHeight: scroller.scrollHeight,
        rowTop: sidebarRowOffset(searchIndex),
        rowHeight: sidebarTreeRowHeight.value,
        topOcclusionHeight: sidebarTreeRowHeight.value + connectionHeaderHeight,
        align: "nearest",
      });
      updateSidebarScrollMetrics();
      if (useVirtualTree.value) treeScrollerRef.value?.updateVisibleItems(true);
      await nextTick();
      if (!isCurrentTableSearchInteraction(focusRestore)) return;
    }
    // Prefer the pinned copy when both the original row and overlay exist.
    const inputs = Array.from(root.querySelectorAll<HTMLInputElement>("[data-sidebar-table-search-parent-id]")).filter((item) => item.dataset.sidebarTableSearchParentId === focusRestore.parentNodeId);
    const input = inputs.find((item) => item.closest(".sticky-database-header")) ?? inputs[0];
    if (!input) return;

    // Keep the browser's current selection when the tree update preserved the
    // input element. Only restore focus and selection if the async update
    // actually displaced focus or recreated the input.
    if (document.activeElement === input) return;
    if (document.activeElement !== document.body) return;

    input.focus({ preventScroll: true });
    const selection = focusRestore.selection;
    if (!selection) {
      const end = input.value.length;
      input.setSelectionRange(end, end);
      return;
    }

    const valueLength = input.value.length;
    const start = Math.min(selection.start, valueLength);
    const end = Math.min(selection.end, valueLength);
    input.setSelectionRange(start, end, selection.direction);
  });
}

const userAdminVisibility = computed(() => sidebarUserAdminVisibility(store.treeNodes, store.getConfig, store.connections));
const displayedTreeNodes = computed(() => sortConnectionListForDisplay(orderSidebarConnectionUtilitiesForDisplay(userAdminVisibility.value.nodes), settingsStore.editorSettings.sidebarConnectionSortMode));
// Refreshes, invalidations and comment updates replace the snapshot. Tracking
// every field of every indexed table makes a search depend on the entire catalog.
const localTableSearchResults = shallowRef<Record<string, TableInfo[] | null>>({});
const localTableSearchScopes = new Map<string, SidebarRegexScopeIdentity>();
const localTableCommentUpdates = createSidebarTableCommentUpdates();
const localTableSearchRequestRevisions = new Map<string, number>();
type InvalidatedTableSearchScope = SidebarRegexScopeIdentity & { parentNodeId: string };
const pendingInvalidatedTableSearchScopes = new Map<string, InvalidatedTableSearchScope>();
function globalSearchConnectionRoots() {
  const database = activeSearchDatabase.value;
  const nodes = database ? restrictSidebarSearchTreeToDatabase(store.treeNodes, database) : store.treeNodes;
  return [...store.connectedIds].flatMap((connectionId) => {
    if (database && database.connectionId !== connectionId) return [];
    const path = findNodePathByIdentity(nodes, connectionId, { connectionId, database: "", nodeType: "connection" });
    const root = path?.[path.length - 1];
    return root ? [{ connectionId, root }] : [];
  });
}

function globalSearchDatabaseScope(root: TreeNode) {
  if (activeSearchDatabase.value) return new Set([activeSearchDatabase.value.id]);
  return resolveSidebarSearchDatabaseScope(root, {
    enabled: settingsStore.editorSettings.sidebarSearchOpenedDatabasesOnly,
    isChildrenLoaded: store.isTreeNodeChildrenLoaded,
    openDatabaseKeys: queryStore.openDatabaseKeys,
  });
}

const globalSearchContext = [
  () => {
    const database = activeSearchDatabase.value;
    return database ? JSON.stringify([database.connectionId, database.id, database.database, database.catalog]) : "";
  },
  () => regexMode.value,
  () => settingsStore.editorSettings.sidebarSearchMatchMode,
  () => settingsStore.editorSettings.sidebarGlobalSearchLocal,
  () => settingsStore.editorSettings.sidebarObjectDisplay,
  () => settingsStore.editorSettings.sidebarSearchOpenedDatabasesOnly,
  () => [...store.connectedIds].sort().join("\0"),
  () => [...queryStore.openDatabaseKeys].sort().join("\0"),
  () => {
    if (!settingsStore.editorSettings.sidebarSearchOpenedDatabasesOnly) return "";
    // Tree-only opens do not change editor tab keys. Observe scope membership,
    // not descendant metadata or expansion flags, to avoid restarting builds.
    return JSON.stringify(
      globalSearchConnectionRoots().map(({ connectionId, root }) => {
        const scope = resolveSidebarSearchDatabaseScope(root, { enabled: true, isChildrenLoaded: store.isTreeNodeChildrenLoaded, openDatabaseKeys: queryStore.openDatabaseKeys });
        return [connectionId, [...(scope ?? [])].sort()];
      }),
    );
  },
  () => store.sidebarTableSearchIndexInvalidation.revision,
  () => selectedSearchScopes.value.join(","),
];
const qualifiedGlobalSearch = computed(() => {
  if (regexMode.value || !deferredSearchQuery.value) return null;
  return splitQualifiedTableQuery(deferredSearchQuery.value);
});

// Paged database lists (huge ProxySQL schema counts) keep most databases out of
// the tree; mount the ones this search matches so the filter below can show
// them. In `schema.table` the first segment names the MySQL database.
const databaseSearchQuery = computed(() => {
  const qualified = qualifiedGlobalSearch.value;
  if (searchOnlyExpandedBranches.value || activeSearchDatabase.value || (searchableNodeTypes.value && !searchableNodeTypes.value.has("database"))) return "";
  return qualified ? (qualified.database ?? qualified.schema) : deferredSearchQuery.value;
});
watch([databaseSearchQuery, regexMode, searchMatchMode], ([query, regex, matchMode]) => void store.revealSidebarPagedSearchMatches(query, { regexMode: regex, matchMode }));

// The query only gates whether an index build happens (filtering is client-side
// and the cache key is query-independent), so pass the bare object name and let
// the schema qualifier narrow the results here.
const globalIndexSearchQuery = computed(() => qualifiedGlobalSearch.value?.name ?? deferredSearchQuery.value);

const { scopes: globalTableSearchScopes, isLoading: isGlobalIndexLoading } = useSidebarSearchIndexes({
  query: computed(() => (searchOnlyExpandedBranches.value ? "" : globalIndexSearchQuery.value)),
  context: [
    ...globalSearchContext,
    () => {
      const qualified = qualifiedGlobalSearch.value;
      if (!qualified || settingsStore.editorSettings.sidebarGlobalSearchLocal) return;
      return `${qualified.database?.toLowerCase() ?? ""}\0${qualified.schema.toLowerCase()}`;
    },
  ],
  commentUpdate: () => store.sidebarTableCommentUpdate,
  load: loadGlobalTableSearchIndexes,
  onError: (error) => toast(error instanceof Error ? error.message : String(error), 5000),
});
const {
  results: remoteSearchResults,
  isLoading: isRemoteSearchLoading,
  removeVerifiedTriggerNode: removeVerifiedRemoteTriggerNode,
} = useSidebarRemoteSearch({
  query: searchQuery,
  enabled: computed(() => !searchOnlyExpandedBranches.value && !regexMode.value && !settingsStore.editorSettings.sidebarGlobalSearchLocal && !searchableNodeTypes.value),
  context: [...globalSearchContext, () => store.sidebarObjectSearchRevision],
  load: loadGlobalRemoteSearchResults,
  onError: (error) => toast(error instanceof Error ? error.message : String(error), 5000),
});
const isSidebarSearchLoading = computed(() => isGlobalIndexLoading.value || isRemoteSearchLoading.value);

async function loadGlobalRemoteSearchResults(query: string, signal: AbortSignal, onProgress: (results: SidebarRemoteSearchResult[]) => void) {
  const results: SidebarRemoteSearchResult[][] = [];
  await runSidebarSearchTasks(
    globalSearchConnectionRoots().map(({ connectionId, root }, index) => async () => {
      if (signal.aborted || !store.connectedIds.has(connectionId)) return;
      results[index] = await collectSidebarRemoteSearchResults({
        root,
        connectionId,
        databaseScope: globalSearchDatabaseScope(root),
        signal,
        includeScope: (node) => {
          const qualified = splitQualifiedTableQuery(query);
          return !qualified || !node.schema?.trim() || qualifiedTableQueryMatchesScope(qualified, node);
        },
        isSimpleParent: (node) => !sidebarIndexedObjectGroupTypes.has(node.type) && isGlobalTableIndexParent(node),
        discover: discoverGlobalSearchChildren,
        search: (node, publish) => store.searchSidebarObjects(node, query, signal, publish),
        onProgress,
        onError: (error) => toast(error instanceof Error ? error.message : String(error), 5000),
      });
    }),
  );
  return results.flat();
}

function isGlobalTableIndexParent(node: TreeNode): boolean {
  if (sidebarIndexedObjectGroupTypes.has(node.type)) return true;
  if (settingsStore.editorSettings.sidebarObjectDisplay !== "simple") return false;
  if (node.type === "schema" || node.type === "linked-server-schema") return true;
  if (node.type !== "database") return false;
  const config = store.getConfig(node.connectionId || "");
  return config?.db_type !== "sqlserver" && !(usesTreeSchemaMode(effectiveDatabaseTypeForConnection(config)) && !connectionUsesDatabaseObjectTreeMode(config)) && !connectionShouldDiscoverJdbcSchemas(config);
}

// Discovery can outlive the search scope. Metadata loaders expand their targets,
// so restore the user's most recent toggle, including toggles made while loading.
const pendingSearchExpansions = new Set<{ node: TreeNode; expanded: boolean | undefined }>();
async function discoverGlobalSearchChildren(node: TreeNode): Promise<readonly TreeNode[]> {
  if (node.children?.some((child) => sidebarIndexedObjectGroupTypes.has(child.type) || child.type === "database" || child.type === "schema" || child.type === "doris-catalog")) return node.children;
  if (!node.connectionId || !store.connectedIds.has(node.connectionId) || store.isTreeNodeChildrenLoaded(node.id)) return node.children ?? [];
  const pending = { node, expanded: node.isExpanded };
  pendingSearchExpansions.add(pending);
  try {
    if (node.type === "connection") {
      await store.loadConnectedConnectionRootForSidebarSearch(node.connectionId, { sidebarSearch: true });
    } else {
      await store.loadTreeNodeChildren(node, { searchFilter: "", allowGlobalSearchMismatch: true, expectedSidebarSearchQuery: "", sidebarSearch: true });
    }
    return node.children ?? [];
  } finally {
    pendingSearchExpansions.delete(pending);
    node.isExpanded = pending.expanded;
  }
}

async function loadGlobalTableSearchIndexes(shouldCancel: () => boolean, onProgress: (scopes: SidebarRegexIndexScope[]) => void): Promise<SidebarRegexIndexScope[]> {
  if (searchableNodeTypes.value && !["table", "view", "materialized_view"].some((type) => searchableNodeTypes.value?.has(type as TreeNodeType))) return [];
  if (regexMode.value || settingsStore.editorSettings.sidebarGlobalSearchLocal) {
    const database = activeSearchDatabase.value;
    return collectSidebarRegexIndexScopes(
      {
        loadSidebarTableSearchIndexScopes: () => store.loadSidebarTableSearchIndexScopes(database ? (scope) => scope.connectionId === database.connectionId && scope.database === database.database && scope.catalog === database.catalog : undefined),
        loadSidebarTableSearchIndex: (parent) => store.loadSidebarTableSearchIndex(parent.parentNodeId, parent),
      },
      database ? restrictSidebarSearchTreeToDatabase(store.treeNodes, database) : store.treeNodes,
      shouldCancel,
    );
  }
  const results: SidebarRegexIndexScope[][] = [];
  const database = activeSearchDatabase.value;
  await runSidebarSearchTasks(
    globalSearchConnectionRoots().map(({ connectionId, root }, index) => async () => {
      if (shouldCancel() || !store.connectedIds.has(connectionId)) return;
      const databaseScope = globalSearchDatabaseScope(root);
      const qualified = qualifiedGlobalSearch.value;
      // Schema-scoped nodes attribute all indexed rows to that schema.
      const includeScope = (scope: Pick<TreeNode, "database" | "schema" | "catalog">) => !qualified || !scope.schema?.trim() || qualifiedTableQueryMatchesScope(qualified, scope);
      try {
        results[index] = await collectSidebarGlobalSearchIndexes(
          {
            loadCachedScopes: async () =>
              (
                await store.loadSidebarTableSearchIndexScopes(
                  (scope) =>
                    scope.connectionId === connectionId &&
                    (!database || (scope.database === database.database && scope.catalog === database.catalog)) &&
                    includeScope(scope) &&
                    (settingsStore.editorSettings.sidebarObjectDisplay === "simple" ? !scope.nodeType.startsWith("group-") : sidebarIndexedObjectGroupTypes.has(scope.nodeType as TreeNodeType)),
                )
              ).map(({ scope, entries, stale }) => ({ ...scope, entries, stale })),
            isIndexParent: isGlobalTableIndexParent,
            includeScope,
            discover: discoverGlobalSearchChildren,
            loadIndex: (node, options) => {
              if (shouldCancel() || !store.connectedIds.has(connectionId)) return Promise.resolve(null);
              return store.ensureSidebarTableSearchIndex(node.id, globalIndexSearchQuery.value, { connectionId, database: node.database ?? "", schema: node.schema, catalog: node.catalog, nodeType: node.type }, { connectedOnly: true, refresh: options?.refresh });
            },
            onError: (_node, error) => toast(error instanceof Error ? error.message : String(error), 5000),
          },
          [root],
          connectionId,
          databaseScope,
          shouldCancel,
          (scopes) => {
            results[index] = scopes;
            onProgress(results.flat());
          },
        );
      } catch (error) {
        if (!shouldCancel()) toast(error instanceof Error ? error.message : String(error), 5000);
      }
    }),
  );
  return results.flat();
}

function filterGloballyIndexedTables(nodes: TreeNode[], literalConnectionMatches: TreeNode[] = [], database?: TreeNode): TreeNode[] {
  if (!deferredSearchQuery.value) return nodes;
  const qualified = qualifiedGlobalSearch.value;
  const matcher = createSidebarLabelMatcher(qualified?.name ?? deferredSearchQuery.value, { regexMode: regexMode.value, matchMode: searchMatchMode.value });
  const includeComment = regexMode.value || searchMatchMode.value !== "exact";
  const matchingScopes = globalTableSearchScopes.value
    .filter((scope) => !database || (scope.connectionId === database.connectionId && scope.database === database.database && scope.catalog === database.catalog))
    .map((scope) => ({
      ...scope,
      entries: scope.entries.filter((entry) => (!qualified || qualifiedTableQueryMatchesScope(qualified, { database: scope.database, schema: entry.schema ?? scope.schema, catalog: scope.catalog })) && (!!matcher(entry.name, "object") || (includeComment && !!matcher(entry.comment || "", "object")))),
    }))
    .filter((scope) => scope.entries.length > 0);
  // Keep the matched namespace and connections that match the literal query.
  return mergeSidebarRegexIndexScopes(nodes, matchingScopes, store.resolveSidebarSearchDetailTable, { scopesOnly: !!qualified, literalConnectionMatches });
}

const activeLocalTableSearchQueries = computed(() => (settingsStore.editorSettings.sidebarTableSearchLocal ? store.sidebarTableSearchQueries : undefined));
watch([deferredSearchQuery, regexMode, searchMatchMode, activeLocalTableSearchQueries, () => store.sidebarTableSearchIndexInvalidation.revision, () => [...store.connectedIds].join("\0")], store.clearSidebarSearchDetailTables, { flush: "sync" });

watch(
  () => store.sidebarTableCommentUpdate,
  (update) => {
    if (!update) return;
    localTableCommentUpdates.record(update);
    const results = { ...localTableSearchResults.value };
    for (const [parentNodeId, scope] of localTableSearchScopes) {
      const entries = results[parentNodeId];
      if (entries) results[parentNodeId] = patchSidebarTableComments(scope, entries, [update]);
    }
    localTableSearchResults.value = results;
  },
  { flush: "sync" },
);

function scheduleLocalSidebarTableSearchRefresh(parentNodeId: string, focusRestore?: TableSearchFocusRestore) {
  scheduleExclusiveSidebarTableSearchDebounce(parentNodeId, localTableSearchDebouncer, remoteTableSearchDebouncer, () => {
    void loadLocalTableSearchResults(parentNodeId, false, focusRestore);
  });
}

function invalidatedTableSearchScopeKey(scope: InvalidatedTableSearchScope): string {
  return [scope.connectionId, scope.catalog ?? "", scope.database, scope.schema ?? "", scope.nodeType, scope.parentNodeId].join("\0");
}

function localTableSearchScope(parentNodeId: string): SidebarRegexScopeIdentity | undefined {
  const find = (nodes: readonly TreeNode[]): TreeNode | undefined => {
    for (const node of nodes) {
      if (node.id === parentNodeId) return node;
      const child = find(node.children ?? []);
      if (child) return child;
    }
    return undefined;
  };
  const parent = find(store.treeNodes);
  return parent?.connectionId && parent.database !== undefined ? { connectionId: parent.connectionId, database: parent.database, schema: parent.schema, catalog: parent.catalog, nodeType: parent.type } : undefined;
}

async function loadLocalTableSearchResults(parentNodeId: string, refresh = false, focusRestore?: TableSearchFocusRestore, identity?: SidebarRegexScopeIdentity) {
  const requestRevision = (localTableSearchRequestRevisions.get(parentNodeId) ?? 0) + 1;
  localTableSearchRequestRevisions.set(parentNodeId, requestRevision);
  const scope = identity ?? localTableSearchScope(parentNodeId);
  const updates = localTableCommentUpdates.begin();
  try {
    const query = store.sidebarTableSearchQueries[parentNodeId]?.trim() ?? "";
    const entries = await store.ensureSidebarTableSearchIndex(parentNodeId, query, identity, { refresh });
    if (localTableSearchRequestRevisions.get(parentNodeId) !== requestRevision) return;
    if (query || refresh) {
      if (scope) localTableSearchScopes.set(parentNodeId, scope);
      localTableSearchResults.value = { ...localTableSearchResults.value, [parentNodeId]: scope && entries ? updates.patchEntries(scope, entries) : entries };
    }
  } finally {
    updates.finish();
    if (focusRestore) restoreTableSearchInput(focusRestore);
  }
}

function refreshPendingInvalidatedTableSearchScopes() {
  for (const [scopeKey, scope] of pendingInvalidatedTableSearchScopes) {
    const query = store.sidebarTableSearchQueries[scope.parentNodeId]?.trim() ?? "";
    if (!settingsStore.editorSettings.sidebarTableSearchLocal || !query) {
      pendingInvalidatedTableSearchScopes.delete(scopeKey);
      continue;
    }
    if (!store.connectedIds.has(scope.connectionId)) continue;
    if (!findNodePathByIdentity(store.treeNodes, scope.parentNodeId, scope)) continue;
    pendingInvalidatedTableSearchScopes.delete(scopeKey);
    void loadLocalTableSearchResults(scope.parentNodeId, true, undefined, scope).catch((error) => {
      console.debug("[DBX][sidebar-table-search:index-rebuild-failed]", { scope, error });
    });
  }
}

watch(
  () => store.sidebarTableSearchIndexInvalidation,
  (invalidation) => {
    if (!invalidation.scopes.length) return;
    const nextResults = { ...localTableSearchResults.value };
    for (const scope of invalidation.scopes) {
      delete nextResults[scope.parentNodeId];
      localTableSearchScopes.delete(scope.parentNodeId);
      localTableSearchDebouncer.cancel(scope.parentNodeId);
      pendingInvalidatedTableSearchScopes.set(invalidatedTableSearchScopeKey(scope), scope);
    }
    localTableSearchResults.value = nextResults;
    refreshPendingInvalidatedTableSearchScopes();
  },
);

const connectionSearchNodeTypes = new Set<TreeNodeType>(["connection"]);
const filteredNodes = computed(() => {
  let nodes = displayedTreeNodes.value;
  if (showConnectedConnectionsOnly.value) {
    nodes = filterSidebarTreeToConnectedConnections(nodes, store.connectedIds);
  }

  if (!isTreeSearchFiltering.value) nodes = filterConnectionIndexes(nodes, indexSearchConnectionIds.value, connectionIndexSearchQueries.value);
  nodes = filterLocallySearchedTables(nodes, {
    enabled: settingsStore.editorSettings.sidebarTableSearchLocal,
    queries: store.sidebarTableSearchQueries,
    indexedResults: localTableSearchResults.value,
    matchMode: searchMatchMode.value,
    resolveIndexedTable: store.resolveSidebarSearchDetailTable,
  });
  nodes = narrowRemotelySearchedTables(nodes, {
    enabled: !settingsStore.editorSettings.sidebarTableSearchLocal,
    queries: store.sidebarTableSearchQueries,
    matchMode: searchMatchMode.value,
  });
  const qualified = qualifiedGlobalSearch.value;
  const treeSearchOptions = {
    regexMode: regexMode.value,
    matchMode: searchMatchMode.value,
    expandedOnly: searchOnlyExpandedBranches.value,
    searchExpandedIds: searchExpandedIds.value,
    resolveLabel: (node: TreeNode) => (node.type === "nacos-access-control" ? t("nacos.accessControlSidebarLabel") : node.label),
  };
  // Restrict the live tree before a qualified search projects only matching scope nodes.
  const database = deferredSearchQuery.value ? activeSearchDatabase.value : undefined;
  if (database) nodes = restrictSidebarSearchTreeToDatabase(nodes, database);
  // Indexes may reconstruct collapsed paths. Skip even a previous snapshot
  // while the search loaders are cancelling their in-flight requests.
  if (!searchOnlyExpandedBranches.value) {
    // Dotted text can also be a literal part of a connection name, such as an IP address.
    const literalConnectionMatches = qualified && (!searchableNodeTypes.value || searchableNodeTypes.value.has("connection")) ? filterSidebarTree(nodes, deferredSearchQuery.value, searchCollapsedIds.value, connectionSearchNodeTypes, treeSearchOptions) : [];
    nodes = filterGloballyIndexedTables(nodes, literalConnectionMatches, database);
    nodes = mergeSidebarRemoteSearchResults(nodes, remoteSearchResults.value);
  }
  if (settingsStore.editorSettings.hideCommonColumns) {
    nodes = hideSidebarCommonColumns(nodes, resolveHiddenCommonColumnNames(settingsStore.editorSettings), (name, connectionId) => {
      const config = store.getConfig(connectionId);
      return tableStructureIdentifierComparisonKey(name, effectiveDatabaseTypeForConnection(config), config?.database_info);
    });
  }
  if (settingsStore.editorSettings.sidebarObjectDisplay === "simple" && settingsStore.editorSettings.sidebarSimpleHideIndexes) nodes = hideSimpleSidebarIndexes(nodes);

  // Without an index projection, match qualified names against live rows.
  const q = qualified && !searchOnlyExpandedBranches.value ? "" : deferredSearchQuery.value;
  nodes = filterSidebarTree(nodes, q, searchCollapsedIds.value, searchableNodeTypes.value, treeSearchOptions);
  if (q && !regexMode.value) {
    nodes = filterSidebarSearchRootsByConnectionState(nodes, store.connectedIds);
  }

  return nodes;
});

// Inactive rows are navigation targets, not hits or additional search scopes.
const navigationNodes = computed(() => {
  const query = deferredSearchQuery.value;
  if (!keepInactiveVisible.value || !query || activeSearchDatabase.value || (regexMode.value && compileSearchRegex(query).invalid)) return filteredNodes.value;
  return retainInactiveSidebarNodes(displayedTreeNodes.value, filteredNodes.value, {
    connectedIds: store.connectedIds,
    isChildrenLoaded: store.isTreeNodeChildrenLoaded,
    openDatabaseKeys: queryStore.openDatabaseKeys,
    collapsedIds: searchCollapsedIds.value,
    expandedIds: searchExpandedIds.value,
    showConnectedOnly: showConnectedConnectionsOnly.value,
    searchableNodeTypes: searchableNodeTypes.value,
    openTabs: queryStore.tabs,
  });
});

const sidebarSearchHighlightResolver = computed(() => {
  const scoped = collectScopedSidebarSearchQueries({
    nodes: filteredNodes.value,
    tableQueries: store.sidebarTableSearchQueries,
    indexQueries: connectionIndexSearchQueries.value,
    indexSearchConnectionIds: indexSearchConnectionIds.value,
    includeIndexSearch: !isTreeSearchFiltering.value,
  });
  const resolveSearchHighlight = createSidebarSearchHighlightResolver({
    globalQuery: deferredSearchQuery.value,
    regexMode: regexMode.value,
    matchMode: searchMatchMode.value,
    qualifiedGlobalSearch: qualifiedGlobalSearch.value,
    searchableNodeTypes: searchableNodeTypes.value,
    scopedTableQueries: scoped.scopedTableQueries,
    scopedIndexQueries: scoped.scopedIndexQueries,
  });
  const query = quickLocate.query.value.trim();
  if (!query) return resolveSearchHighlight;

  const locateName = createSidebarHighlightMatcher(query, { matchMode: "fuzzy" });
  return (node: TreeNode) => {
    const previous = resolveSearchHighlight?.(node) ?? null;
    if (!sidebarTableNameDisplayTypes.has(node.type)) return previous;
    return {
      matchLabel: (label: string) => [...locateName(label), ...(previous?.matchLabel(label) ?? [])],
      matchComment: previous?.matchComment ?? null,
      matchSecondary: previous?.matchSecondary ?? null,
    };
  };
});

const projectedConnectionIds = computed<ReadonlySet<string> | null>(() => {
  if (!isRootListPartial.value && !deferredSearchQuery.value) return null;
  const connectionIds = new Set<string>();
  const visit = (nodes: readonly TreeNode[]) => {
    for (const node of nodes) {
      if (node.type === "connection" && node.connectionId) connectionIds.add(node.connectionId);
      if (node.children?.length) visit(node.children);
    }
  };
  visit(navigationNodes.value);
  return connectionIds;
});

const flatNodes = computed<FlatTreeNode[]>(() => {
  const nodes = insertSidebarTableSearchControls(flattenTree(navigationNodes.value), {
    enabled: shouldRenderSidebarTableSearchControls(),
    sidebarObjectDisplay: settingsStore.editorSettings.sidebarObjectDisplay,
    activeQueries: store.sidebarTableSearchQueries,
  });
  const visibleRows = isTreeSearchFiltering.value ? nodes : insertConnectionIndexSearchControls(nodes, indexSearchConnectionIds.value);
  if (settingsStore.editorSettings.sidebarObjectInfoMode !== "comment-below") return visibleRows;
  const rowHeight = sidebarTreeRowHeight.value;
  const fontSize = settingsStore.editorSettings.sidebarFontSize;
  // A two-line row needs space for the name, scaled comment and row padding.
  const commentRowHeight = Math.max(rowHeight + 12, Math.ceil(fontSize * 2.5 + 8));
  let offset = 0;
  return visibleRows.map((item) => {
    const size = sidebarTreeCommentBelowName(item.node) ? commentRowHeight : rowHeight;
    const row = { ...item, size, offset };
    offset += size;
    return row;
  });
});

function sidebarRowOffset(index: number): number {
  const rows = flatNodes.value;
  const last = rows[rows.length - 1];
  if (index === rows.length && last?.offset !== undefined) return last.offset + (last.size ?? sidebarTreeRowHeight.value);
  return rows[index]?.offset ?? index * sidebarTreeRowHeight.value;
}

// Debug instrumentation for the "expanded tree leaves the scroll shell stuck
// (e.g. Dameng connection expanded and the viewport froze near half height)"
// class of layout bugs. Feeds the layout monitor with expand events and
// tree-size changes so its anomaly reports can describe the transition.
function readExpandedSidebarConnections(): SidebarExpandedConnectionInfo[] {
  const expanded: SidebarExpandedConnectionInfo[] = [];
  for (const node of navigationNodes.value) {
    if (node.type !== "connection" && node.type !== "connection-group") continue;
    if (!node.isExpanded) continue;
    let descendantCount = 0;
    const stack = [...(node.children ?? [])];
    while (stack.length > 0) {
      const child = stack.pop() as TreeNode;
      descendantCount += 1;
      if (child.children) stack.push(...child.children);
    }
    expanded.push({ id: node.id, label: node.label, type: node.type, descendantCount });
  }
  return expanded;
}

// Which schema nodes are expanded right now — lets the layout monitor tell a
// user-initiated expand (an expand-toggle event precedes it) from a
// programmatic one (the schema shows up here without one).
function readExpandedSidebarSchemas(): Array<{ id: string; label: string }> {
  const expanded: Array<{ id: string; label: string }> = [];
  for (const connection of navigationNodes.value) {
    if (connection.type !== "connection" && connection.type !== "connection-group") continue;
    const stack = [...(connection.children ?? [])];
    while (stack.length > 0) {
      const child = stack.pop() as TreeNode;
      if (child.type === "schema" && child.isExpanded) expanded.push({ id: child.id, label: child.label });
      if (child.children) stack.push(...child.children);
    }
  }
  return expanded;
}

const sidebarLayoutMonitor = createSidebarLayoutMonitor({
  readContext: () => ({
    flatNodeCount: flatNodes.value.length,
    useVirtualTree: useVirtualTree.value,
    virtualItemSize: sidebarTreeRowHeight.value,
    scrollerEl: currentTreeScroller(),
    shellEl: treeScrollShellRef.value,
    rootEl: rootRef.value ?? null,
    virtualScroller: (treeScrollerRef.value as unknown as Record<string, unknown> | null) ?? null,
    expandedConnections: readExpandedSidebarConnections(),
  }),
});

watch(flatNodes, refreshPendingInvalidatedTableSearchScopes, { flush: "post" });

const sidebarCommentLabelWidths = shallowRef(new Map<string, number>());
let sidebarCommentMeasureFrame = 0;
const sidebarTreeContentWidth = ref(0);
let sidebarTreeContentMeasureFrame = 0;
const sidebarTableNameDisplayTypes = new Set<TreeNodeType>(["table", "view", "materialized_view", "mongo-collection", "dynamodb-table", "vector-collection", "elasticsearch-index"]);
const quickLocateItems = computed(() => flatNodes.value.filter(({ node }) => sidebarTableNameDisplayTypes.has(node.type)).map(({ node }) => ({ id: node.id, name: node.tableName ?? node.label })));
const quickLocate = useObjectQuickLocate(quickLocateItems, locateSidebarObject);
const { active: quickLocateActive, query: quickLocateQuery, status: quickLocateStatus } = quickLocate;
const visibleSearchInput = computed({
  get: () => (quickLocateActive.value ? quickLocateQuery.value : searchQuery.value),
  set: (value: string) => {
    if (quickLocateActive.value) quickLocateQuery.value = value;
    else searchQuery.value = value;
  },
});
function toggleQuickLocate() {
  quickLocate.toggle();
  nextTick(() => searchInputRef.value?.focus());
}
const sidebarStorageDisplayTypes = new Set<TreeNodeType>(["database", "table", "materialized_view"]);

function sidebarCommentLabel(node: TreeNode): string {
  const label = sidebarTableNameDisplayTypes.has(node.type) ? sidebarDisplayTableName(node.label, settingsStore.editorSettings.sidebarHiddenTablePrefixes) : sidebarTreeDisplayLabel(node, t, node.connectionId ? effectiveDatabaseTypeForConnection(store.getConfig(node.connectionId)) : undefined);
  return node.valid === false ? `${label} · INVALID` : label;
}

// Shared by the aligned comment column and the full horizontal content width.
// Pin controls are reserved separately so unpinned siblings stay aligned too.
const sidebarTreeLeadingWidthItems = computed(() => {
  // Only comment alignment and horizontal scrolling consume these measurements.
  if (settingsStore.editorSettings.sidebarObjectInfoMode !== "comment-aligned" && !settingsStore.editorSettings.sidebarAllowHorizontalScroll) return [];
  return flatNodes.value.map(({ id, depth, node }) => {
    const config = node.connectionId ? store.getConfig(node.connectionId) : undefined;
    const badges: string[] = [];
    if (node.type === "column" && node.meta) badges.push(t((node.meta as ColumnInfo).is_nullable ? "structureEditor.nullable" : "structureEditor.notNull"));
    if (["database", "redis-db", "mongo-db"].includes(node.type) && node.connectionId && typeof node.database === "string" && store.isDefaultDatabase(node.connectionId, node.database)) badges.push(t("editor.defaultDatabase"));
    if (node.type === "schema" && node.connectionId && node.schema && store.isDefaultSchema(node.connectionId, node.schema)) badges.push(t("editor.defaultSchema"));
    if (showSidebarRowProductionBadge(node, config) && isSidebarProductionContainer(node)) badges.push("PROD");
    const secondary = sidebarTreeSecondaryValue(node, t, config ? effectiveDatabaseTypeForConnection(config) : undefined);
    const iconExtraWidth = sidebarTreeIconSize(node.type, config, settingsStore.editorSettings.sidebarConnectionIconStyle) - 14;
    const leadingExtraWidth = iconExtraWidth + (secondary && node.type === "elasticsearch-index" ? 16 : 0) + (node.type === "oracle-db-links" ? 26 : 0);
    return { id, depth, node, label: sidebarCommentLabel(node), badges, secondary, leadingExtraWidth };
  });
});

function measureSidebarTreeLeadingWidth(item: (typeof sidebarTreeLeadingWidthItems.value)[number], context: CanvasRenderingContext2D): number {
  return context.measureText(item.label).width + item.leadingExtraWidth + item.badges.reduce((width, badge) => width + context.measureText(badge).width + 24, 0) + (item.secondary ? context.measureText(item.secondary).width + 8 : 0);
}

function measureSidebarCommentLabelWidths() {
  sidebarCommentMeasureFrame = 0;
  if (settingsStore.editorSettings.sidebarObjectInfoMode !== "comment-aligned" || typeof document === "undefined" || !rootRef.value) {
    sidebarCommentLabelWidths.value = new Map();
    return;
  }

  const context = document.createElement("canvas").getContext("2d");
  if (!context) return;
  const style = window.getComputedStyle(rootRef.value);
  context.font = `${style.fontWeight} 10px ${style.fontFamily}`;
  const badgePaddingAndGapWidth = 16;
  const nullableBadgeWidth = context.measureText(t("structureEditor.nullable")).width + badgePaddingAndGapWidth;
  const notNullBadgeWidth = context.measureText(t("structureEditor.notNull")).width + badgePaddingAndGapWidth;
  context.font = style.font || `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  sidebarCommentLabelWidths.value = alignedSidebarCommentLabelWidths(
    sidebarTreeLeadingWidthItems.value.map((item) => ({
      id: item.id,
      depth: item.depth,
      alignable: isSidebarCommentAlignableNode(item.node),
      hasComment: !!sidebarTreeNodeComment(item.node, settingsStore.editorSettings.sidebarShowConnectionNotes),
      labelWidth: settingsStore.editorSettings.sidebarAllowHorizontalScroll
        ? measureSidebarTreeLeadingWidth(item, context)
        : context.measureText(item.label).width + (item.node.type === "column" && item.node.meta ? ((item.node.meta as ColumnInfo).is_nullable ? nullableBadgeWidth : notNullBadgeWidth) : 0),
    })),
  );
}

function scheduleSidebarCommentLabelMeasure() {
  if (typeof window === "undefined") {
    measureSidebarCommentLabelWidths();
    return;
  }
  if (sidebarCommentMeasureFrame) window.cancelAnimationFrame(sidebarCommentMeasureFrame);
  sidebarCommentMeasureFrame = window.requestAnimationFrame(measureSidebarCommentLabelWidths);
}

// The countdown ticks every second, but only a change in membership affects row widths.
const sidebarUnlockedIds = computed<ReadonlySet<string>>((previous) => {
  const ids = unlockStore.unlockedConnectionIds;
  if (previous && previous.size === ids.length && ids.every((id) => previous.has(id))) return previous;
  return new Set(ids);
});

// Describe every expanded row, including those outside the virtual viewport.
// Keep text measurement independent of mounted TreeItems so scrolling cannot
// change the horizontal range or truncate a newly materialized row.
const sidebarTreeNaturalWidthItems = computed(() => {
  if (!settingsStore.editorSettings.sidebarAllowHorizontalScroll) return [];
  return sidebarTreeLeadingWidthItems.value.map((item) => {
    const { depth, node } = item;
    const mode = settingsStore.editorSettings.sidebarObjectInfoMode;
    const comment = mode.startsWith("comment-") && !(mode === "comment-below" && sidebarTreeCommentBelowName(node)) ? (sidebarTreeNodeComment(node, settingsStore.editorSettings.sidebarShowConnectionNotes) ?? undefined) : undefined;
    const config = node.connectionId ? store.getConfig(node.connectionId) : undefined;
    const leadingExtraWidth = item.leadingExtraWidth + (node.pinned || store.isTreeNodePinned(node) ? sidebarPinnedActionSlotWidthPx : 0);
    let trailingWidth = showSidebarRowProductionBadge(node, config) && !isSidebarProductionContainer(node) ? 24 : 0;
    // Reserve status/control slots regardless of transient connected/loading
    // state, avoiding horizontal jumps when a connection changes status.
    if (node.type === "database") trailingWidth += 14;
    if (node.type === "connection") {
      trailingWidth += 38;
      const compatibilityReadOnly = mysqlDataCharsetEnabled(config);
      if (config?.read_only || compatibilityReadOnly) trailingWidth += 24; // Compact lock (16px) and row gap (8px).
      if (config?.read_only && !compatibilityReadOnly && sidebarUnlockedIds.value.has(config.id)) trailingWidth += 26; // Tabular m:ss and inner gap.
    }
    return {
      ...item,
      depth,
      // 连接行的自然宽度需要涵盖 endpoint 文本与两字宽间隔（仅用于测量，渲染由 TreeItem 完成）。
      // 全角空格近似 2em 间隔；endpoint 实际渲染字号更小（0.85em），测量按行字号略高估，安全。
      label: node.type === "connection" && settingsStore.editorSettings.sidebarShowConnectionEndpoints ? [item.label, "　　", connectionEndpointUserLabel(config)].join("").trimEnd() : item.label,
      usesNaturalWidth: usesFullWidthTreeLabel(node.type, settingsStore.editorSettings.sidebarAllowHorizontalScroll),
      comment,
      rightAlignedComment: mode === "comment-right",
      trailingText: (mode === "size" || mode === "comment-and-size") && sidebarStorageDisplayTypes.has(node.type) ? formatSidebarObjectStorage(store.sidebarTableSizeBytes(node)) : undefined,
      trailingWidth,
      leadingExtraWidth,
      alignedWidth: comment && mode === "comment-aligned" && node.type !== "connection" ? (sidebarCommentLabelWidths.value.get(node.id) ?? 0) + (canTreeNodePin(node.type) ? sidebarPinnedActionSlotWidthPx : 0) : 0,
    };
  });
});

function measureSidebarTreeContentWidth() {
  sidebarTreeContentMeasureFrame = 0;
  if (!settingsStore.editorSettings.sidebarAllowHorizontalScroll || typeof document === "undefined" || !rootRef.value) {
    sidebarTreeContentWidth.value = 0;
    return;
  }

  const context = document.createElement("canvas").getContext("2d");
  if (!context) return;
  const style = window.getComputedStyle(rootRef.value);
  context.font = style.font || `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  sidebarTreeContentWidth.value = sidebarTreeNaturalContentWidth(
    sidebarTreeNaturalWidthItems.value.map((item) => ({
      ...item,
      leadingWidth: Math.max(item.alignedWidth, measureSidebarTreeLeadingWidth(item, context)),
    })),
    (text) => context.measureText(text).width,
    settingsStore.editorSettings.sidebarIndent,
  );
  syncStickyRowHorizontalPosition();
  void nextTick(scheduleSidebarScrollMetricsUpdate);
}

function scheduleSidebarTreeContentWidthMeasure() {
  if (typeof window === "undefined") {
    measureSidebarTreeContentWidth();
    return;
  }
  if (sidebarTreeContentMeasureFrame) window.cancelAnimationFrame(sidebarTreeContentMeasureFrame);
  sidebarTreeContentMeasureFrame = window.requestAnimationFrame(measureSidebarTreeContentWidth);
}

watch(
  [
    sidebarTreeLeadingWidthItems,
    locale,
    () => settingsStore.editorSettings.sidebarAllowHorizontalScroll,
    () => settingsStore.editorSettings.sidebarObjectInfoMode,
    () => settingsStore.editorSettings.sidebarShowConnectionNotes,
    () => settingsStore.editorSettings.sidebarHiddenTablePrefixes,
    () => settingsStore.editorSettings.uiFontFamily,
    () => settingsStore.editorSettings.uiScale,
    () => settingsStore.editorSettings.sidebarFontSize,
  ],
  scheduleSidebarCommentLabelMeasure,
  {
    flush: "post",
    immediate: true,
  },
);

watch(
  [sidebarTreeNaturalWidthItems, () => settingsStore.editorSettings.uiFontFamily, () => settingsStore.editorSettings.uiScale, () => settingsStore.editorSettings.sidebarIndent, () => settingsStore.editorSettings.sidebarFontSize, () => settingsStore.editorSettings.sidebarDensity],
  scheduleSidebarTreeContentWidthMeasure,
  {
    flush: "post",
    immediate: true,
  },
);

const visibleSidebarTableStorageScopes = computed(() => {
  if (settingsStore.editorSettings.sidebarObjectInfoMode !== "size" && settingsStore.editorSettings.sidebarObjectInfoMode !== "comment-and-size") return [];
  return sidebarTableStorageScopes(flatNodes.value.map(({ node }) => node)).filter((scope) => supportsSidebarTableStorage(store.getConfig(scope.connectionId)));
});

watch(
  visibleSidebarTableStorageScopes,
  (scopes) => {
    for (const scope of scopes) void store.loadSidebarTableStorage(scope);
  },
  { flush: "post", immediate: true },
);
// Build all lookup tables in one linear pass whenever the visible tree changes.
// Selection, scrolling and sticky headers then avoid repeated full-array scans.
const flatTreeIndex = computed(() =>
  createFlatTreeIndex(flatNodes.value, {
    isSelectable: (node) => !isSidebarTableSearchControlNode(node),
    isBoundary: (type) => type === "connection" || type === "connection-group",
    isDatabaseContainer: (type) => DATABASE_LEVEL_TYPES.has(type),
    isSchemaContainer: (type) => SCHEMA_LEVEL_TYPES.has(type),
  }),
);
const visibleNodes = computed<TreeNode[]>(() => flatTreeIndex.value.visibleNodes);
const selectableVisibleNodes = computed<TreeNode[]>(() => flatTreeIndex.value.selectableVisibleNodes);
const selectableVisibleNodeIndexById = computed(() => flatTreeIndex.value.selectableVisibleNodeIndexById);
// Virtualization with hysteresis: switching between the plain and virtual
// renderers remounts the tree (scroll reset), so once virtualized stay virtual
// until the tree drops well below the threshold — otherwise search/filter
// oscillation around the boundary would thrash between the two branches.
const treeVirtualizationArmed = ref(false);
watch(
  () => flatNodes.value.length,
  (count) => {
    if (treeVirtualizationArmed.value) {
      if (count < SIDEBAR_TREE_VIRTUALIZE_THRESHOLD - SIDEBAR_TREE_VIRTUALIZE_HYSTERESIS) {
        treeVirtualizationArmed.value = false;
      }
    } else if (shouldVirtualizeFlatTree(count)) {
      treeVirtualizationArmed.value = true;
    }
  },
  { immediate: true },
);
const useVirtualTree = computed(() => treeVirtualizationArmed.value);

// The plain and virtual branches mount separate scroller elements; keep the
// scroll position when the renderer flips so crossing the threshold does not
// jump the viewport. RecycleScroller mounts in prerender mode (totalSize=0)
// and only applies its full virtual height once `.ready` patches in, so wait
// until it is ready before writing scrollTop and refreshing its view pool.
let rendererSwitchScrollRestoreToken = 0;
let rendererSwitchScrollRestoreInFlight = false;
let pendingRendererSwitchScrollSnapshot: SidebarTreeScrollSnapshot | null = null;

async function restoreSidebarTreeScrollAfterRendererSwitch(virtual: boolean, snapshot: SidebarTreeScrollSnapshot, token: number) {
  const applyScroll = (next: HTMLElement) => {
    next.scrollTop = resolveSidebarTreeRestoredScrollTop(snapshot, {
      virtual,
      scroller: next,
      rowHeight: sidebarTreeRowHeight.value,
      getRowOffset: sidebarRowOffset,
      getNodeIndex: (nodeId) => flatTreeIndex.value.flatNodeIndexById.get(nodeId),
    });
    if (snapshot.scrollLeft > 0) next.scrollLeft = snapshot.scrollLeft;
    if (virtual) treeScrollerRef.value?.updateVisibleItems(true);
    updateSidebarScrollMetrics();
  };

  rendererSwitchScrollRestoreInFlight = true;
  pendingRendererSwitchScrollSnapshot = snapshot;
  try {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await nextTick();
      if (token !== rendererSwitchScrollRestoreToken || useVirtualTree.value !== virtual) return;
      const next = (virtual ? treeScrollerRef.value?.$el : plainTreeScrollerRef.value) as HTMLElement | undefined;
      if (next && (!virtual || isSidebarVirtualScrollerReady(next))) {
        applyScroll(next);
        return;
      }
    }
    if (token !== rendererSwitchScrollRestoreToken || useVirtualTree.value !== virtual) return;
    const fallback = (virtual ? treeScrollerRef.value?.$el : plainTreeScrollerRef.value) as HTMLElement | undefined;
    if (fallback) applyScroll(fallback);
  } finally {
    if (token === rendererSwitchScrollRestoreToken) {
      rendererSwitchScrollRestoreInFlight = false;
      pendingRendererSwitchScrollSnapshot = null;
    }
  }
}

watch(useVirtualTree, async (virtual, wasVirtual) => {
  const token = ++rendererSwitchScrollRestoreToken;
  // Background metadata changes can remount the focused search input even
  // when no local query change is available to schedule focus restoration.
  const active = document.activeElement;
  const tableSearchParentId = active instanceof HTMLInputElement && rootRef.value?.contains(active) ? active.dataset.sidebarTableSearchParentId : undefined;
  const focusRestore = tableSearchParentId ? captureTableSearchFocus(tableSearchParentId) : undefined;
  if (focusRestore) {
    latestTableSearchInteractionParentId = focusRestore.parentNodeId;
    latestTableSearchInteractionId = focusRestore.interactionId;
  }
  const previous = (wasVirtual ? treeScrollerRef.value?.$el : plainTreeScrollerRef.value) as HTMLElement | undefined;
  const snapshot =
    pendingRendererSwitchScrollSnapshot ??
    captureSidebarTreeScrollSnapshot(previous, {
      selectedNodeId: store.selectedTreeNodeId,
      hasNode: (nodeId) => flatTreeIndex.value.flatNodeIndexById.has(nodeId),
    });
  if (!snapshot.scrollTop && !snapshot.scrollLeft) {
    rendererSwitchScrollRestoreInFlight = false;
    pendingRendererSwitchScrollSnapshot = null;
  } else {
    await restoreSidebarTreeScrollAfterRendererSwitch(virtual, snapshot, token);
  }
  if (focusRestore && token === rendererSwitchScrollRestoreToken) restoreTableSearchInput(focusRestore);
});
const activeTab = computed(() => queryStore.tabs.find((tab) => tab.id === queryStore.activeTabId));
const hasTreeMultiSelection = computed(() => store.connectionMultiSelectActive || store.selectedTreeNodeIds.length > 1);

watch(
  () => [userAdminVisibility.value.hiddenNodeIds, store.selectedTreeNodeId, store.treeSelectionAnchorId, [...store.selectedTreeNodeIds]] as const,
  ([hiddenNodeIds]) => {
    if (!hiddenNodeIds.size) return;
    const next = pruneTreeSelectionToVisibleNodeIds(
      { has: (id) => !hiddenNodeIds.has(id) },
      {
        nodeIds: store.selectedTreeNodeIds,
        activeNodeId: store.selectedTreeNodeId,
        anchorNodeId: store.treeSelectionAnchorId,
      },
    );
    if (next.nodeIds.length !== store.selectedTreeNodeIds.length) store.selectedTreeNodeIds = [...next.nodeIds];
    if (next.activeNodeId !== store.selectedTreeNodeId) store.selectedTreeNodeId = next.activeNodeId;
    if (next.anchorNodeId !== store.treeSelectionAnchorId) store.treeSelectionAnchorId = next.anchorNodeId;
    if (!next.nodeIds.length) store.connectionMultiSelectActive = false;
  },
  { flush: "post", immediate: true },
);

watch(
  () => (hasTreeMultiSelection.value ? flatTreeIndex.value.nodeById : null),
  (visibleNodeIds) => {
    if (!visibleNodeIds) return;
    const next = pruneTreeSelectionToVisibleNodeIds(visibleNodeIds, {
      nodeIds: store.selectedTreeNodeIds,
      activeNodeId: store.selectedTreeNodeId,
      anchorNodeId: store.treeSelectionAnchorId,
    });
    const selectionChanged = next.nodeIds.length !== store.selectedTreeNodeIds.length || next.nodeIds.some((id, index) => id !== store.selectedTreeNodeIds[index]);
    if (!selectionChanged && next.activeNodeId === store.selectedTreeNodeId && next.anchorNodeId === store.treeSelectionAnchorId) return;
    store.selectedTreeNodeIds = [...next.nodeIds];
    store.selectedTreeNodeId = next.activeNodeId;
    store.treeSelectionAnchorId = next.anchorNodeId;
    if (!next.nodeIds.length) store.connectionMultiSelectActive = false;
  },
  { flush: "post" },
);

// --- Sticky database header ---
// Both renderers use the same overlay instead of CSS `position: sticky` on
// individual rows. A shared overlay can be pushed out by the next connection
// boundary, while native sticky rows would cover that non-sticky connection.
const stickyScrollTop = ref(0);
const plainStickyContainerIndex = ref(-1);
const plainStickyConnectionIndex = ref(-1);
const sidebarScrollMetrics = ref({ scrollTop: 0, scrollLeft: 0, clientHeight: 0, clientWidth: 0, scrollHeight: 0, scrollWidth: 0 });
const stickyRowRef = ref<HTMLElement | null>(null);
const stickyConnectionRowRef = ref<HTMLElement | null>(null);
const isScrollingSidebar = ref(false);
const isDraggingSidebarScrollbar = ref(false);
const isDraggingSidebarHorizontalScrollbar = ref(false);
let sidebarScrollbarResizeObserver: ResizeObserver | null = null;
let sidebarScrollbarAnimationFrame = 0;
let sidebarScrollbarDragOffset = 0;
let sidebarHorizontalScrollbarDragOffset = 0;
let sidebarScrollingTimer = 0;

function updateSidebarScrollMetrics() {
  const scroller = currentTreeScroller();
  if (!scroller) {
    sidebarScrollMetrics.value = { scrollTop: 0, scrollLeft: 0, clientHeight: 0, clientWidth: 0, scrollHeight: 0, scrollWidth: 0 };
    syncStickyRowHorizontalPosition(null);
    return;
  }

  stickyScrollTop.value = scroller.scrollTop;
  if (useVirtualTree.value || isTreeSearchFiltering.value) {
    plainStickyContainerIndex.value = -1;
    plainStickyConnectionIndex.value = -1;
  } else {
    const scrollerTop = scroller.getBoundingClientRect().top + scroller.clientTop;
    const rows = Array.from(scroller.querySelectorAll<HTMLElement>("[data-node-id]")).map((row) => ({ nodeId: row.dataset.nodeId ?? "", top: row.getBoundingClientRect().top }));
    plainStickyContainerIndex.value = resolvePlainStickyContainerIndex(flatNodes.value, flatTreeIndex.value, rows, scrollerTop);
    plainStickyConnectionIndex.value = resolvePlainStickyContainerIndex(flatNodes.value, flatTreeIndex.value, rows, scrollerTop, "connection");
  }
  sidebarScrollMetrics.value = {
    scrollTop: scroller.scrollTop,
    scrollLeft: scroller.scrollLeft,
    clientHeight: scroller.clientHeight,
    clientWidth: scroller.clientWidth,
    scrollHeight: scroller.scrollHeight,
    scrollWidth: scroller.scrollWidth,
  };
  syncStickyRowHorizontalPosition(scroller);
}

function scheduleSidebarScrollMetricsUpdate() {
  window.cancelAnimationFrame(sidebarScrollbarAnimationFrame);
  sidebarScrollbarAnimationFrame = window.requestAnimationFrame(updateSidebarScrollMetrics);
}

function onTreeScroll() {
  isScrollingSidebar.value = true;
  window.clearTimeout(sidebarScrollingTimer);
  sidebarScrollingTimer = window.setTimeout(() => {
    isScrollingSidebar.value = false;
  }, 700);
  syncStickyRowHorizontalPosition();
  scheduleSidebarScrollMetricsUpdate();
}

function onTreeWheel(event: WheelEvent) {
  const scroller = currentTreeScroller();
  if (!scroller || !settingsStore.editorSettings.sidebarAllowHorizontalScroll || !event.shiftKey) return;
  if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true]")) return;
  const delta = sidebarHorizontalWheelDelta({
    enabled: true,
    shiftKey: event.shiftKey,
    deltaX: event.deltaX,
    deltaY: event.deltaY,
    deltaMode: event.deltaMode,
    lineHeight: sidebarTreeRowHeight.value,
    scrollLeft: scroller.scrollLeft,
    clientWidth: scroller.clientWidth,
    scrollWidth: scroller.scrollWidth,
  });
  if (delta === 0) return;
  const previous = scroller.scrollLeft;
  scroller.scrollLeft += delta;
  if (scroller.scrollLeft === previous) return;
  syncStickyRowHorizontalPosition(scroller);
  event.preventDefault();
  scheduleSidebarScrollMetricsUpdate();
}

// RecycleScroller only emits scrollStart/scrollEnd, not continuous scroll, so
// attach a native passive listener on its root element once it mounts.
watch(
  treeScrollerRef,
  (scroller, _old, onCleanup) => {
    const el = (scroller?.$el as HTMLElement | undefined) ?? null;
    if (!el) return;
    el.addEventListener("scroll", onTreeScroll, { passive: true });
    onCleanup(() => el.removeEventListener("scroll", onTreeScroll));
  },
  { flush: "post" },
);

watch(
  [treeScrollerRef, plainTreeScrollerRef, useVirtualTree],
  (_value, _oldValue, onCleanup) => {
    sidebarScrollbarResizeObserver?.disconnect();
    sidebarScrollbarResizeObserver = null;

    const scroller = currentTreeScroller();
    if (!scroller) return;

    sidebarScrollbarResizeObserver = new ResizeObserver(scheduleSidebarScrollMetricsUpdate);
    sidebarScrollbarResizeObserver.observe(scroller);
    const content = scroller.querySelector<HTMLElement>(".connection-tree-content");
    if (content) sidebarScrollbarResizeObserver.observe(content);
    scheduleSidebarScrollMetricsUpdate();

    onCleanup(() => {
      sidebarScrollbarResizeObserver?.disconnect();
      sidebarScrollbarResizeObserver = null;
    });
  },
  { flush: "post" },
);

const stickyContainerIndex = computed(() => {
  const nodes = flatNodes.value;
  const rowHeight = sidebarTreeRowHeight.value;
  const scrollTop = stickyScrollTop.value;
  let topIndex = Math.min(Math.floor(scrollTop / rowHeight), nodes.length - 1);
  if (nodes[0]?.offset !== undefined) {
    let start = 0;
    let end = nodes.length;
    while (end - start > 1) {
      const middle = Math.floor((start + end) / 2);
      if (nodes[middle]!.offset! <= scrollTop) start = middle;
      else end = middle;
    }
    topIndex = start;
  }
  if (isTreeSearchFiltering.value) return { index: -1, topIndex };
  if (!useVirtualTree.value) return { index: plainStickyContainerIndex.value, topIndex };
  const containerIndex = flatTreeIndex.value.stickyContainerIndexByIndex[topIndex] ?? -1;
  const containerTop = nodes[containerIndex]?.offset ?? containerIndex * rowHeight;
  return { index: containerIndex >= 0 && scrollTop > containerTop ? containerIndex : -1, topIndex };
});

const stickyNode = computed<FlatTreeNode | null>(() => flatNodes.value[stickyContainerIndex.value.index] ?? null);

const stickyConnectionIndex = computed(() => {
  if (isTreeSearchFiltering.value || stickyScrollTop.value <= 0) return -1;
  if (!useVirtualTree.value) return plainStickyConnectionIndex.value;
  const index = flatTreeIndex.value.connectionIndexByIndex[stickyContainerIndex.value.topIndex] ?? -1;
  return index >= 0 && stickyScrollTop.value > sidebarRowOffset(index) ? index : -1;
});
const stickyConnection = computed(() => {
  const connection = flatNodes.value[stickyConnectionIndex.value];
  return connection?.node.isExpanded ? connection : null;
});
const stickyConnectionStyle = computed<CSSProperties>(() => {
  if (!stickyConnection.value) return {};
  const height = sidebarTreeRowHeight.value;
  const nextBoundary = flatTreeIndex.value.nextBoundaryIndexByIndex[stickyConnectionIndex.value] ?? -1;
  if (nextBoundary < 0) return { height: `${height}px` };
  let distance = sidebarRowOffset(nextBoundary) - stickyScrollTop.value;
  if (!useVirtualTree.value) {
    const scroller = plainTreeScrollerRef.value;
    const nextId = flatNodes.value[nextBoundary]?.id;
    const row = nextId ? scroller?.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nextId)}"]`) : undefined;
    if (scroller && row) distance = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientTop;
  }
  return { height: `${height}px`, transform: `translateY(${Math.min(0, distance - height)}px)` };
});
const stickyConnectionHeight = computed(() => (stickyConnection.value ? sidebarTreeRowHeight.value : 0));

// Search controls belong to their parent subtree, including schema and table
// group scopes. Build the lookup once per tree change, not on every scroll.
type StickyTableSearchScope = { item: FlatTreeNode; endIndex: number };
function buildTableSearchScopeIndex(nodes: readonly FlatTreeNode[]): (StickyTableSearchScope | undefined)[] {
  const stack: { depth: number; scope: StickyTableSearchScope }[] = [];
  const byIndex: (StickyTableSearchScope | undefined)[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const item = nodes[index];
    while (stack.length && item.depth <= stack[stack.length - 1].depth) {
      stack.pop()!.scope.endIndex = index;
    }
    if (isSidebarTableSearchControlNode(item.node)) {
      const scope = { item, endIndex: nodes.length };
      stack.push({ depth: item.depth - 1, scope });
    }
    byIndex.push(stack[stack.length - 1]?.scope);
  }
  return byIndex;
}
const tableSearchScopeByIndex = computed(() => buildTableSearchScopeIndex(flatNodes.value));

const stickyTableSearchScope = computed(() => {
  const { index: containerIndex, topIndex } = stickyContainerIndex.value;
  if (containerIndex < 0) return null;
  // The search row pins as it reaches the bottom of the database header.
  const nextNode = flatNodes.value[topIndex + 1];
  const index = nextNode && isSidebarTableSearchControlNode(nextNode.node) ? topIndex + 1 : topIndex;
  const scope = tableSearchScopeByIndex.value[index];
  if (!scope || flatTreeIndex.value.stickyContainerIndexByIndex[index] !== containerIndex) return null;
  // A sibling group/schema ends the search scope, not the database header.
  // Remove only the search row before it would cover that sibling. Database
  // and connection boundaries still push the complete overlay out below.
  const scopeEndsInSameContainer = flatTreeIndex.value.stickyContainerIndexByIndex[scope.endIndex] === containerIndex;
  const scopeEndTop = flatNodes.value[scope.endIndex]?.offset ?? scope.endIndex * sidebarTreeRowHeight.value;
  if (scopeEndsInSameContainer && scopeEndTop - stickyScrollTop.value <= 2 * sidebarTreeRowHeight.value) return null;
  return scope;
});
const stickyTableSearchNode = computed(() => stickyTableSearchScope.value?.item ?? null);

function syncStickyRowHorizontalPosition(scroller = currentTreeScroller()) {
  for (const row of [stickyRowRef.value, stickyConnectionRowRef.value]) {
    if (!row) continue;
    if (!settingsStore.editorSettings.sidebarAllowHorizontalScroll || !scroller) {
      row.style.removeProperty("width");
      row.style.removeProperty("transform");
    } else {
      row.style.width = `${Math.max(scroller.clientWidth, sidebarTreeContentWidth.value)}px`;
      row.style.transform = `translate3d(${-scroller.scrollLeft}px, 0, 0)`;
    }
  }
}

watch(
  [stickyNode, stickyConnection, useVirtualTree, treeScrollerRef, plainTreeScrollerRef],
  () => {
    void nextTick(() => syncStickyRowHorizontalPosition());
  },
  { flush: "post", immediate: true },
);
const stickyHeaderHeight = computed(() => sidebarTreeRowHeight.value * (stickyTableSearchNode.value ? 2 : 1));

const stickyHeaderStyle = computed<CSSProperties>(() => {
  const currentIndex = stickyContainerIndex.value.index;
  if (currentIndex < 0) return {};
  const node = flatNodes.value[currentIndex];
  if (!node) return {};
  const nextContainerIndex = SCHEMA_LEVEL_TYPES.has(node.type) ? flatTreeIndex.value.nextSchemaContainerIndexByIndex[currentIndex] : flatTreeIndex.value.nextDatabaseContainerIndexByIndex[currentIndex];
  const nextBoundaryIndex = flatTreeIndex.value.nextBoundaryIndexByIndex[currentIndex] ?? -1;
  const nextCollisionIndex = nextContainerIndex < 0 ? nextBoundaryIndex : nextBoundaryIndex < 0 ? nextContainerIndex : Math.min(nextContainerIndex, nextBoundaryIndex);
  if (nextCollisionIndex < 0) return {};
  const nextTop = flatNodes.value[nextCollisionIndex]?.offset ?? nextCollisionIndex * sidebarTreeRowHeight.value;
  let distanceToNext = nextTop - stickyScrollTop.value;
  if (!useVirtualTree.value) {
    const scroller = plainTreeScrollerRef.value;
    const nextNodeId = flatNodes.value[nextCollisionIndex]?.id;
    const nextRow = nextNodeId ? Array.from(scroller?.querySelectorAll<HTMLElement>("[data-node-id]") ?? []).find((row) => row.dataset.nodeId === nextNodeId) : undefined;
    if (scroller && nextRow) distanceToNext = nextRow.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  }
  const clearance = distanceToNext - stickyHeaderHeight.value;
  return {
    "--sticky-header-clearance": `${clearance}px`,
    ...(clearance < 0 ? { transform: `translateY(${clearance}px)` } : {}),
  };
});

const stickyContainerStyle = computed<CSSProperties>(() => ({
  ...stickyHeaderStyle.value,
  transform: `translateY(min(0px, calc(var(--sticky-header-clearance, 100vh) - ${stickyConnectionHeight.value}px)))`,
}));

// Keep the badge outside the translated header so production-to-production
// handovers do not cover or remount it. Both tree renderers share this context.
const stickyProductionContext = computed(() => {
  const node = stickyNode.value?.node;
  return showSidebarStickyProductionBadge(node, node?.connectionId ? store.getConfig(node.connectionId) : undefined);
});

// Clamp tracking when the tree rebuilds, preserving the search input in the
// overlay when its results change instead of unmounting it on each keystroke.
watch(flatNodes, (nodes, previousNodes) => {
  // The diagnostic events walk the whole expanded tree; only do that work when
  // the layout monitor is actually armed (dev default, disabled in production).
  if (sidebarLayoutMonitor.isEnabled()) {
    const previousCount = previousNodes?.length ?? 0;
    if (nodes.length !== previousCount) {
      const previousIds = new Set((previousNodes ?? []).map((entry) => entry.id));
      const added = nodes
        .filter((entry) => !previousIds.has(entry.id))
        .slice(0, 5)
        .map((entry) => ({ type: entry.node.type, label: entry.node.label }));
      sidebarLayoutMonitor.recordEvent({
        type: "tree-change",
        prevCount: previousCount,
        count: nodes.length,
        expandedConnections: readExpandedSidebarConnections(),
        added,
        expandedSchemas: readExpandedSidebarSchemas(),
      });
    }
  }
  const contextMenuTarget = sidebarContextMenuTarget.value;
  if (contextMenuTarget) {
    const visibleContextMenuTarget = nodes.find(({ node }) => matchesSidebarActionTarget(node, contextMenuTarget))?.node;
    if (!visibleContextMenuTarget || visibleContextMenuTarget.valid === false) {
      sidebarContextMenuRef.value?.close();
      clearSidebarContextMenu();
    }
  }
  stickyScrollTop.value = Math.min(stickyScrollTop.value, Math.max(0, sidebarRowOffset(nodes.length) - sidebarScrollMetrics.value.clientHeight));
  void nextTick(scheduleSidebarScrollMetricsUpdate);
  // After a structural change (list grew/shrunk, e.g. a Dameng connection
  // expands or collapses) or a same-length search projection replacement,
  // reconcile the virtual scroller with the browser's scroll position. The
  // recycle pool is rebuilt from the live scrollTop, but scrollTop is only
  // clamped on the next layout, so right after a shrink the pool can still
  // target a window beyond the new content — the viewport then lands inside
  // the end spacer and shows a blank region until the next scroll event.
  // Reading scrollHeight forces that layout (applying the clamp), then one
  // explicit pool refresh keeps the rendered window aligned.
  if (!flatTreeRowsChanged(nodes, previousNodes)) return;
  if (!useVirtualTree.value) return;
  void nextTick(() => {
    const scroller = treeScrollerRef.value;
    if (!scroller) return;
    const el = scroller.$el as HTMLElement | undefined;
    if (!el || rendererSwitchScrollRestoreInFlight || !isSidebarVirtualScrollerReady(el)) return;
    if (el.scrollHeight > 0) {
      const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (el.scrollTop > maxScrollTop) el.scrollTop = maxScrollTop;
    }
    scroller.updateVisibleItems(true);
  });
});

const sidebarTreeOverflowClass = computed(() => (settingsStore.editorSettings.sidebarAllowHorizontalScroll ? "overflow-x-auto sidebar-tree-horizontal-scroll" : "overflow-x-hidden"));
const sidebarTreeScrollerStyle = computed<CSSProperties>(() => ({ "--sidebar-tree-content-width": `${sidebarTreeContentWidth.value}px` }) as CSSProperties);

const hasSidebarVerticalOverflow = computed(() => sidebarScrollMetrics.value.scrollHeight > sidebarScrollMetrics.value.clientHeight + 1);
const hasSidebarHorizontalOverflow = computed(() => settingsStore.editorSettings.sidebarAllowHorizontalScroll && sidebarScrollMetrics.value.scrollWidth > sidebarScrollMetrics.value.clientWidth + 1);

watch(
  () => settingsStore.editorSettings.sidebarAllowHorizontalScroll,
  (enabled) =>
    void nextTick(() => {
      const scroller = currentTreeScroller();
      if (!enabled && scroller) scroller.scrollLeft = 0;
      syncStickyRowHorizontalPosition(scroller);
      scheduleSidebarScrollMetricsUpdate();
    }),
  { flush: "post" },
);

function sidebarScrollbarGeometry() {
  const { scrollTop, clientHeight, scrollHeight } = sidebarScrollMetrics.value;
  const trackHeight = sidebarScrollbarTrackRef.value?.clientHeight ?? Math.max(0, clientHeight - 8);
  const { thumbOffset, thumbSize, maxThumbOffset, maxScrollOffset } = calculateSidebarScrollbarGeometry({
    scrollOffset: scrollTop,
    viewportSize: clientHeight,
    contentSize: scrollHeight,
    trackSize: trackHeight,
  });
  return { thumbTop: thumbOffset, thumbHeight: thumbSize, maxThumbTop: maxThumbOffset, maxScrollTop: maxScrollOffset };
}

const sidebarScrollbarThumbStyle = computed<CSSProperties>(() => {
  const { thumbTop, thumbHeight } = sidebarScrollbarGeometry();
  return {
    height: `${thumbHeight}px`,
    transform: `translateY(${thumbTop}px)`,
  };
});

function setSidebarScrollFromPointer(clientY: number, offset: number) {
  const scroller = currentTreeScroller();
  const track = sidebarScrollbarTrackRef.value;
  if (!scroller || !track) return;

  const rect = track.getBoundingClientRect();
  const { maxThumbTop, maxScrollTop } = sidebarScrollbarGeometry();
  if (maxThumbTop <= 0) return;

  const thumbTop = Math.min(maxThumbTop, Math.max(0, clientY - rect.top - offset));
  scroller.scrollTop = (thumbTop / maxThumbTop) * maxScrollTop;
  updateSidebarScrollMetrics();
}

function stopSidebarScrollbarDrag() {
  isDraggingSidebarScrollbar.value = false;
  window.removeEventListener("pointermove", onSidebarScrollbarPointerMove);
  window.removeEventListener("pointerup", stopSidebarScrollbarDrag);
  window.removeEventListener("pointercancel", stopSidebarScrollbarDrag);
}

function onSidebarScrollbarPointerMove(event: PointerEvent) {
  event.preventDefault();
  setSidebarScrollFromPointer(event.clientY, sidebarScrollbarDragOffset);
}

function onSidebarScrollbarTrackPointerDown(event: PointerEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  const { thumbHeight } = sidebarScrollbarGeometry();
  sidebarScrollbarDragOffset = thumbHeight / 2;
  setSidebarScrollFromPointer(event.clientY, sidebarScrollbarDragOffset);
  isDraggingSidebarScrollbar.value = true;
  window.addEventListener("pointermove", onSidebarScrollbarPointerMove);
  window.addEventListener("pointerup", stopSidebarScrollbarDrag);
  window.addEventListener("pointercancel", stopSidebarScrollbarDrag);
}

function onSidebarScrollbarThumbPointerDown(event: PointerEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  const track = sidebarScrollbarTrackRef.value;
  if (!track) return;

  const rect = track.getBoundingClientRect();
  const { thumbTop } = sidebarScrollbarGeometry();
  sidebarScrollbarDragOffset = event.clientY - rect.top - thumbTop;
  isDraggingSidebarScrollbar.value = true;
  window.addEventListener("pointermove", onSidebarScrollbarPointerMove);
  window.addEventListener("pointerup", stopSidebarScrollbarDrag);
  window.addEventListener("pointercancel", stopSidebarScrollbarDrag);
}

function sidebarHorizontalScrollbarGeometry() {
  const { scrollLeft, clientWidth, scrollWidth } = sidebarScrollMetrics.value;
  const trackWidth = sidebarHorizontalScrollbarTrackRef.value?.clientWidth ?? clientWidth;
  const { thumbOffset, thumbSize, maxThumbOffset, maxScrollOffset } = calculateSidebarScrollbarGeometry({
    scrollOffset: scrollLeft,
    viewportSize: clientWidth,
    contentSize: scrollWidth,
    trackSize: trackWidth,
  });
  return { thumbLeft: thumbOffset, thumbWidth: thumbSize, maxThumbLeft: maxThumbOffset, maxScrollLeft: maxScrollOffset };
}

const sidebarHorizontalScrollbarThumbStyle = computed<CSSProperties>(() => {
  const { thumbLeft, thumbWidth } = sidebarHorizontalScrollbarGeometry();
  return {
    width: `${thumbWidth}px`,
    transform: `translateX(${thumbLeft}px)`,
  };
});

function setSidebarHorizontalScrollFromPointer(clientX: number, offset: number) {
  const scroller = currentTreeScroller();
  const track = sidebarHorizontalScrollbarTrackRef.value;
  if (!scroller || !track) return;

  const rect = track.getBoundingClientRect();
  const { maxThumbLeft, maxScrollLeft } = sidebarHorizontalScrollbarGeometry();
  if (maxThumbLeft <= 0) return;

  const thumbLeft = Math.min(maxThumbLeft, Math.max(0, clientX - rect.left - offset));
  scroller.scrollLeft = (thumbLeft / maxThumbLeft) * maxScrollLeft;
  syncStickyRowHorizontalPosition(scroller);
  updateSidebarScrollMetrics();
}

function stopSidebarHorizontalScrollbarDrag() {
  isDraggingSidebarHorizontalScrollbar.value = false;
  window.removeEventListener("pointermove", onSidebarHorizontalScrollbarPointerMove);
  window.removeEventListener("pointerup", stopSidebarHorizontalScrollbarDrag);
  window.removeEventListener("pointercancel", stopSidebarHorizontalScrollbarDrag);
}

function onSidebarHorizontalScrollbarPointerMove(event: PointerEvent) {
  event.preventDefault();
  setSidebarHorizontalScrollFromPointer(event.clientX, sidebarHorizontalScrollbarDragOffset);
}

function onSidebarHorizontalScrollbarTrackPointerDown(event: PointerEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  const { thumbWidth } = sidebarHorizontalScrollbarGeometry();
  sidebarHorizontalScrollbarDragOffset = thumbWidth / 2;
  setSidebarHorizontalScrollFromPointer(event.clientX, sidebarHorizontalScrollbarDragOffset);
  isDraggingSidebarHorizontalScrollbar.value = true;
  window.addEventListener("pointermove", onSidebarHorizontalScrollbarPointerMove);
  window.addEventListener("pointerup", stopSidebarHorizontalScrollbarDrag);
  window.addEventListener("pointercancel", stopSidebarHorizontalScrollbarDrag);
}

function onSidebarHorizontalScrollbarThumbPointerDown(event: PointerEvent) {
  if (event.button !== 0) return;
  event.preventDefault();
  const track = sidebarHorizontalScrollbarTrackRef.value;
  if (!track) return;

  const rect = track.getBoundingClientRect();
  const { thumbLeft } = sidebarHorizontalScrollbarGeometry();
  sidebarHorizontalScrollbarDragOffset = event.clientX - rect.left - thumbLeft;
  isDraggingSidebarHorizontalScrollbar.value = true;
  window.addEventListener("pointermove", onSidebarHorizontalScrollbarPointerMove);
  window.addEventListener("pointerup", stopSidebarHorizontalScrollbarDrag);
  window.addEventListener("pointercancel", stopSidebarHorizontalScrollbarDrag);
}

const pasteHandlerRegistry = createSidebarPasteHandlerRegistry();

provide(sidebarTreeContextKey, {
  getIndexSearchQuery: (parentNodeId) => connectionIndexSearchQueries.value[parentNodeId] ?? "",
  setIndexSearchQuery: (parentNodeId, query) => {
    const focusRestore = captureTableSearchFocus(parentNodeId);
    latestTableSearchInteractionParentId = parentNodeId;
    latestTableSearchInteractionId = focusRestore.interactionId;
    connectionIndexSearchQueries.value = { ...connectionIndexSearchQueries.value, [parentNodeId]: query };
    restoreTableSearchInput(focusRestore);
  },
  getVisibleNodes: () => selectableVisibleNodes.value,
  getVisibleNodeIndex: (id: string) => selectableVisibleNodeIndexById.value.get(id) ?? -1,
  openOracleDatabaseLinks: openSidebarOracleDatabaseLinks,
  getVisibleFlatNodes: () => flatNodes.value.filter((item) => !isSidebarTableSearchControlNode(item.node)),
  focusTreeNode: (nodeId: string) => {
    void focusSidebarTreeNode(nodeId);
  },
  getProjectedConnectionIds: () => projectedConnectionIds.value,
  // Cover both sides of the input debounce: the immediate query prevents a
  // collapse while a projection is about to start, and the deferred query
  // keeps the currently rendered projection alive while clearing settles.
  isSearchProjectionActive: () => isTreeSearchFiltering.value || !!deferredSearchQuery.value,
  getSearchHighlight: (node) => sidebarSearchHighlightResolver.value?.(node) ?? null,
  retainSearchDetailTable: (node) => {
    if (deferredSearchQuery.value || Object.keys(activeLocalTableSearchQueries.value ?? {}).length > 0) store.retainSidebarSearchDetailTable(node);
  },
  findSearchDetailNode: store.findSidebarSearchDetailNode,
  removeVerifiedTriggerNode: removeVerifiedRemoteTriggerNode,
  getTreeLoadSearchOptions: () => {
    if (!deferredSearchQuery.value) return undefined;
    return { searchFilter: "", allowGlobalSearchMismatch: true, expectedSidebarSearchQuery: "" };
  },
  setTableSearchQuery: (parentNodeId, query, local) => {
    const focusRestore = captureTableSearchFocus(parentNodeId);
    latestTableSearchInteractionParentId = parentNodeId;
    latestTableSearchInteractionId = focusRestore.interactionId;
    store.setSidebarTableSearchQuery(parentNodeId, query);
    if (local) {
      localTableSearchFocusPending = true;
      void nextTick(() => {
        restoreTableSearchInput(focusRestore);
        localTableSearchFocusPending = false;
      });
      scheduleLocalSidebarTableSearchRefresh(parentNodeId, focusRestore);
    } else scheduleSidebarTableSearchRefresh(parentNodeId, { focusRestore });
  },
  refreshTableSearchIndex: (parentNodeId) => {
    // Re-fetch the live object list before rebuilding the local index. The
    // index refresh used to scan the database correctly, but the tree itself
    // still contained the old first page, so newly-created tables could not
    // be rendered even though they were present in the refreshed index.
    const findNode = (nodes: TreeNode[]): TreeNode | undefined => {
      for (const node of nodes) {
        if (node.id === parentNodeId) return node;
        const found = node.children ? findNode(node.children) : undefined;
        if (found) return found;
      }
      return undefined;
    };
    void (async () => {
      const parent = findNode(store.treeNodes);
      if (parent?.connectionId && parent.database && (parent.type === "database" || parent.type === "schema" || parent.type === "linked-server-schema" || sidebarSearchableObjectGroupTypes().has(parent.type))) {
        // Refresh only the searched object group. Refreshing the database/schema
        // node also reloads views, routines, triggers, etc., causing a visible
        // redraw of the whole sidebar for a single-group operation.
        if (sidebarSearchableObjectGroupTypes().has(parent.type)) {
          await store.loadObjectGroupChildren(parent, { force: true });
        } else if (localTableSearchParentTypes.has(parent.type)) {
          await store.loadTables(parent.connectionId, parent.database, parent.schema, { force: true });
        }
      }
      await loadLocalTableSearchResults(parentNodeId, true);
    })().catch((error) => {
      // Keep refresh failures inside the UI action boundary instead of
      // leaving an unhandled Promise rejection when metadata loading fails.
      toast(error instanceof Error ? error.message : String(error), 5000);
    });
  },
  registerPasteHandler: pasteHandlerRegistry.register,
});
provide(sidebarTreeRuntimeKey, sidebarTreeRuntime);

function bindSidebarTreeRuntimeHost(host: Element | ComponentPublicInstance | null) {
  const runtimeHost = host as SidebarTreeRuntimeHostInstance | null;
  sidebarTreeRuntimeHostRef.value = runtimeHost;
  sidebarTreeRuntime.bindHost(runtimeHost);
}

const pendingRenameNodeId = ref<string | null>(null);
const highlightedNodeId = ref<string | null>(null);
let highlightTimer: number | undefined;

// 等待虚拟列表渲染后再高亮。
function waitForSidebarRenderFrame(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => resolve());
  });
}

// 重新触发定位高亮，支持连续定位同一节点。
async function flashSidebarNode(nodeId: string) {
  window.clearTimeout(highlightTimer);
  highlightedNodeId.value = null;
  await nextTick();
  await waitForSidebarRenderFrame();

  highlightedNodeId.value = nodeId;
  highlightTimer = window.setTimeout(() => {
    if (highlightedNodeId.value === nodeId) highlightedNodeId.value = null;
  }, 2200);
}

function topOcclusionHeightForSidebarNode(nodeId: string): number {
  if (stickyConnection.value?.id === nodeId) return 0;
  const sticky = stickyNode.value;
  return stickyConnectionHeight.value + (sticky && sticky.id !== nodeId ? stickyHeaderHeight.value : 0);
}

/** Select and reveal a freshly created table group. */
async function focusCreatedTableVGroup(groupId: string) {
  store.selectedTreeNodeId = groupId;
  await scrollToSidebarNode(groupId);
}

async function scrollToSidebarNode(nodeId: string, options?: { align?: SidebarNodeScrollAlign }) {
  await nextTick();

  const index = flatTreeIndex.value.flatNodeIndexById.get(nodeId) ?? -1;
  const scroller = currentTreeScroller();
  if (!scroller || index < 0) return;

  const nextScrollTop = scrollTopForSidebarNode({
    index,
    currentScrollTop: scroller.scrollTop,
    viewportHeight: scroller.clientHeight,
    scrollHeight: scroller.scrollHeight,
    rowTop: sidebarRowOffset(index),
    rowHeight: flatNodes.value[index]?.size ?? sidebarTreeRowHeight.value,
    topOcclusionHeight: topOcclusionHeightForSidebarNode(nodeId),
    ...(options?.align ? { align: options.align } : {}),
  });
  if (nextScrollTop !== scroller.scrollTop) {
    scroller.scrollTop = nextScrollTop;
  }
}

function locateSidebarObject(id: string) {
  store.selectedTreeNodeId = id;
  store.selectedTreeNodeIds = [id];
  store.treeSelectionAnchorId = id;
  store.connectionMultiSelectActive = false;
  void scrollToSidebarNode(id, { align: "smart" });
}

// Arrow-key navigation moves the selection first; only after the row re-renders
// as the tabbable one (tabindex follows selection) can focus follow it.
async function focusSidebarTreeNode(nodeId: string) {
  await nextTick();
  // Scroll before querying the row: the virtualized tree only keeps rows in
  // the materialized window in the DOM, so querying first would never find an
  // out-of-window row and focus would stall at the window edge. Scrolling is
  // index-driven (no DOM lookup) and a no-op when the row is already visible;
  // one render frame lets RecycleScroller materialize the target row.
  await scrollToSidebarNode(nodeId);
  const root = rootRef.value;
  if (!root) return;
  await waitForSidebarRenderFrame();
  const row = root.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`);
  if (!row) return;
  row.focus({ preventScroll: true });
}

function sidebarDialogOpen(): boolean {
  return (
    sidebarDdlOpen.value ||
    sidebarDatabaseDdlOpen.value ||
    !!createIndexConnectionId.value ||
    sidebarElasticsearchIndexMetadataOpen.value ||
    sidebarObjectSourceOpen.value ||
    !!sundbSequence.value ||
    sidebarPostgresSequenceOpen.value ||
    sidebarProcedureOpen.value ||
    sidebarVisibleDatabasesOpen.value ||
    sidebarVisibleSchemasOpen.value ||
    sidebarVisibleNacosNamespacesOpen.value ||
    sidebarTableNameFilterOpen.value
  );
}

function restoreSidebarTreeFocusAfterDialog(nodeId: string | null | undefined) {
  if (!nodeId) return;
  void nextTick(() => {
    if (!sidebarDialogOpen()) void focusSidebarTreeNode(nodeId);
  });
}

async function focusSelectedNode() {
  const nodeId = store.selectedTreeNodeId;
  if (nodeId) await focusSidebarTreeNode(nodeId);
}

function clearSidebarSelection() {
  // Clicking the blank area of the tree clears the current selection. Row
  // clicks call event.stopPropagation(), so this only fires for blank clicks
  // (issue #681 — selection wasn't cleared in double-click activation mode).
  store.connectionMultiSelectActive = false;
  store.selectedTreeNodeId = null;
  store.selectedTreeNodeIds = [];
  store.treeSelectionAnchorId = null;
}

async function createNewGroup() {
  const groupId = store.createConnectionGroup(t("connectionGroup.newGroupDefault"));
  await startRenamingCreatedGroup(groupId);
}

async function startRenamingCreatedGroup(groupId: string) {
  pendingRenameNodeId.value = groupId;
  store.selectedTreeNodeId = groupId;
  if (isRootListPartial.value) {
    searchQuery.value = "";
    deferredSearchQuery.value = "";
    showConnectedConnectionsOnly.value = false;
    clearSearchScopeFilter();
  }

  await scrollToSidebarNode(groupId);
  store.selectedTreeNodeId = groupId;
}

async function startRenamingSavedSqlNode(nodeId: string) {
  pendingRenameNodeId.value = nodeId;
  store.selectedTreeNodeId = nodeId;
  store.selectedTreeNodeIds = [nodeId];
  await scrollToSidebarNode(nodeId);
  store.selectedTreeNodeId = nodeId;
}

async function startRenamingConnectionNode(connectionId: string) {
  pendingRenameNodeId.value = connectionId;
  store.selectedTreeNodeId = connectionId;
  store.selectedTreeNodeIds = [connectionId];
  await scrollToSidebarNode(connectionId);
  store.selectedTreeNodeId = connectionId;
}

function expandSidebarNodePath(nodePath: TreeNode[]): void {
  expandSidebarLocatePath(nodePath, store.canUseLoadedTreeNodeToggle);

  // 表分组行同样是投影出的合成节点（不登记已加载子节点，上面的守卫会跳过），
  // 折叠状态存在布局里，必须经布局 op 展开，否则下次投影又把它折叠回去。
  for (const node of nodePath) {
    if (node.type !== "table-vgroup" || !node.vgroupId) continue;
    const group = store.tableVGroupLayoutFor(node)?.groups.find((current) => current.id === node.vgroupId);
    if (group?.collapsed) store.toggleTableVGroupCollapsed(node, node.vgroupId);
  }

  // Connection groups never register loaded tree children, so the guard above
  // skips them and a collapsed group keeps the target out of the visible flat
  // tree. Reopen them through the layout op so the expansion is persisted and
  // survives the next layout rebuild; flipping isExpanded directly would be
  // reverted by that rebuild (issue #7387).
  const collapsedGroupIds = nodePath.filter((node) => node.type === "connection-group" && !node.isExpanded).map((node) => node.id);
  if (collapsedGroupIds.length > 0) {
    store.expandConnectionGroups(collapsedGroupIds);
  }
}

async function locateActiveTabInSidebar() {
  await locateTabInSidebar(activeTab.value, "smart");
}

async function locateTabInSidebar(tab: QueryTab | undefined | null, align: SidebarNodeScrollAlign = "center") {
  try {
    await locateTabInSidebarTarget(tab, align);
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error), 5000);
  }
}

async function locateTabInSidebarTarget(tab: QueryTab | undefined | null, align: SidebarNodeScrollAlign) {
  if (!tab) return;

  const tabTarget = activeTabSidebarTarget(tab);
  const locatesSavedSql = tabTarget?.type === "saved-sql-file";
  const savedSqlFile = locatesSavedSql ? savedSqlStore.getFile(tabTarget.savedSqlId) : undefined;
  const connId = savedSqlFile?.connectionId ?? tab.connectionId;

  // Reconnect if the connection was disconnected (children are cleared on disconnect)
  if (connId && !store.connectedIds.has(connId)) {
    const config = store.getConfig(connId);
    if (!config) return;
    try {
      await store.connect(config);
    } catch {
      return;
    }
  }

  const config = connId ? store.getConfig(connId) : undefined;
  const rawCursorCandidate = locatesSavedSql ? null : queryCursorTableCandidate(tab, effectiveDatabaseTypeForConnection(config));
  const cursorCandidate = rawCursorCandidate ? normalizeLocateCandidate(rawCursorCandidate, store.treeNodes, config) : null;
  const tabTableCandidate = locatesSavedSql || cursorCandidate ? null : tableLocateCandidateFromTarget(tabTarget, config);
  let locateTableCandidate = cursorCandidate ?? tabTableCandidate;
  let fallbackTarget = locatesSavedSql ? tabTarget : (queryContextTargetFromCandidate(tab, locateTableCandidate ?? rawCursorCandidate) ?? tabTarget);
  if (fallbackTarget?.type === "query-context") {
    if (connectionUsesConnectionRootSchemaMode(config)) {
      const schema = resolveConnectionRootLocateSchema(store.treeNodes, connId, fallbackTarget.schema || fallbackTarget.database, config);
      fallbackTarget = { ...fallbackTarget, database: schema, schema };
    } else {
      fallbackTarget = { ...fallbackTarget, schema: sidebarLocateSchema(config, fallbackTarget.database, fallbackTarget.schema) };
    }
  }
  let initialTarget = locateTableCandidate ? tableTargetFromCandidate(locateTableCandidate) : fallbackTarget;
  if (!initialTarget) return;
  if (initialTarget.type === "query-context" && connectionUsesConnectionRootSchemaMode(config)) {
    const schema = resolveConnectionRootLocateSchema(store.treeNodes, connId, initialTarget.schema || initialTarget.database, config);
    initialTarget = { ...initialTarget, database: schema, schema };
  }

  // Ensure the tree is loaded deep enough to contain the preferred target.
  // Saved SQL rows live below their database's runtime Queries node. Loading
  // the database context first also makes explicit locate work after reconnect.
  const treeLoadTarget: ActiveTabSidebarTarget =
    locatesSavedSql && savedSqlFile?.connectionId && savedSqlFile.database
      ? {
          type: "query-context",
          connectionId: savedSqlFile.connectionId,
          catalog: savedSqlFile.catalog,
          database: savedSqlFile.database,
        }
      : initialTarget;
  await ensureTreeLoadedForTarget(treeLoadTarget, { requireDatabaseChildren: locatesSavedSql });

  if (!locatesSavedSql && locateTableCandidate && connectionUsesConnectionRootSchemaMode(config)) {
    const normalizedAfterLoad = normalizeLocateCandidate(locateTableCandidate, store.treeNodes, config);
    if (normalizedAfterLoad.database !== locateTableCandidate.database || normalizedAfterLoad.schema !== locateTableCandidate.schema) {
      locateTableCandidate = normalizedAfterLoad;
      initialTarget = tableTargetFromCandidate(locateTableCandidate);
      await ensureTreeLoadedForTarget(initialTarget);
    }
  }

  // Clear any active search filter so the node is visible
  if (isRootListPartial.value) {
    searchQuery.value = "";
    deferredSearchQuery.value = "";
    showConnectedConnectionsOnly.value = false;
    clearSearchScopeFilter();
  }

  let target = resolveLoadedLocateTarget(store.treeNodes, initialTarget, locateTableCandidate, config);
  let nodePath = target ? findNodePathForTarget(target, store.treeNodes) : null;
  if (!nodePath && !locatesSavedSql) {
    // The first load may have served a stale schema cache whose async refresh
    // replaced the database node before its tables finished loading, so the
    // table isn't in the tree yet. Force a synchronous reload and retry once so
    // locate reaches the table, not just the database (issue #715).
    await ensureTreeLoadedForTarget(initialTarget, { force: true });
    target = resolveLoadedLocateTarget(store.treeNodes, initialTarget, locateTableCandidate, config);
    nodePath = target ? findNodePathForTarget(target, store.treeNodes) : null;
  }

  if (!nodePath && locateTableCandidate) {
    await store.loadTableForLocate(locateTableCandidate);
    target = resolveLoadedLocateTarget(store.treeNodes, initialTarget, locateTableCandidate, config);
    nodePath = target ? findNodePathForTarget(target, store.treeNodes) : null;
  }

  if (!nodePath && cursorCandidate && fallbackTarget) {
    await ensureTreeLoadedForTarget(fallbackTarget);
    target = fallbackTarget;
    nodePath = findNodePathForTarget(fallbackTarget, store.treeNodes);
  }

  if (!nodePath) {
    toast(t("sidebar.locateTargetNotFound"), 5000);
    return;
  }

  expandSidebarNodePath(nodePath);

  await nextTick();

  const match = target ? findSidebarNodeForTarget(target, flatNodes.value) : null;
  if (!match) return;

  store.selectedTreeNodeId = match.id;
  store.selectedTreeNodeIds = [match.id];
  store.treeSelectionAnchorId = match.id;
  store.connectionMultiSelectActive = false;
  await nextTick();

  await scrollToSidebarNode(match.id, { align });
  await flashSidebarNode(match.id);
}

function tableTargetFromCandidate(candidate: QueryCursorTableCandidate): ActiveTabSidebarTarget {
  return {
    type: "table",
    connectionId: candidate.connectionId,
    database: candidate.database,
    catalog: candidate.catalog,
    schema: candidate.schema,
    tableName: candidate.tableName,
  };
}

async function openPinnedSidebarObject(key: string, entry: PinnedTreeNodeIdentity) {
  const request = beginSidebarAction();
  const isCurrent = () => request === sidebarActionGeneration;
  const config = store.getConfig(entry.connectionId);
  if (!config) return;
  const scope = { connectionId: entry.connectionId, database: entry.database, catalog: entry.catalog || undefined, schema: entry.schema || undefined };
  const findPinnedPath = () => findSidebarNodePath(store.treeNodes, (node) => pinnedTreeNodeIdentityMatches(entry, treeNodePinIdentity(node)));
  openingPinnedObjectKey.value = key;
  try {
    await store.ensureConnected(entry.connectionId);
    if (!isCurrent()) return;
    let path = findPinnedPath();
    if (!path) {
      const target: ActiveTabSidebarTarget = entry.type === "table" ? { type: "table", ...scope, tableName: entry.name } : { type: "query-context", ...scope };
      const requireDatabaseChildren = target.type === "table";
      await ensureTreeLoadedForTarget(target, { requireDatabaseChildren });
      if (!isCurrent()) return;
      path = findPinnedPath();
      if (!path) {
        await ensureTreeLoadedForTarget(target, { force: true, requireDatabaseChildren });
        if (!isCurrent()) return;
        path = findPinnedPath();
      }
      if (!path && target.type === "table") {
        await store.loadTableForLocate(target);
        if (!isCurrent()) return;
        path = findPinnedPath();
      }
    }
    const node = path?.[path.length - 1];
    if (!node || !path) {
      toast(t("sidebar.locateTargetNotFound"), 5000);
      return;
    }
    if (node.type === "table") {
      openSidebarData(node, false, "default", (target, dataRequest) => openPinnedTableData(target, dataRequest, "default", { isCurrent }));
      return;
    }
    if (hasTreeNodeDatabaseContext(node) && supportsObjectBrowserTreeNode(config.db_type, node.type)) {
      store.activeConnectionId = entry.connectionId;
      queryStore.openObjectBrowser(entry.connectionId, node.database, node.schema, node.catalog);
      return;
    }
    expandSidebarNodePath(path);
    if (!node.isExpanded) sidebarTreeRuntime.toggleNode(node);
    store.selectedTreeNodeId = node.id;
    store.selectedTreeNodeIds = [node.id];
    store.treeSelectionAnchorId = node.id;
    store.connectionMultiSelectActive = false;
    await nextTick();
    if (isCurrent()) await scrollToSidebarNode(node.id, { align: "center" });
  } catch (error) {
    if (isCurrent()) toast(t("connection.connectFailed", { message: translateBackendError(t, error) }), 5000);
  } finally {
    if (openingPinnedObjectKey.value === key) openingPinnedObjectKey.value = null;
  }
}

function tableLocateCandidateFromTarget(target: ActiveTabSidebarTarget | null, config: ReturnType<typeof store.getConfig>): QueryCursorTableCandidate | null {
  if (target?.type === "hbase-table") return { connectionId: target.connectionId, database: target.namespace, tableName: target.tableName };
  if (target?.type !== "table") return null;
  return normalizeLocateCandidate(
    {
      connectionId: target.connectionId,
      database: target.database,
      catalog: target.catalog,
      schema: target.schema,
      tableName: target.tableName,
    },
    store.treeNodes,
    config,
  );
}

async function ensureTreeLoadedForTarget(target: ActiveTabSidebarTarget, opts?: { force?: boolean; requireDatabaseChildren?: boolean }) {
  if (target.type === "saved-sql-file" || target.type === "etcd-root" || target.type === "etcd-dashboard" || target.type === "etcd-access-control" || target.type === "zookeeper-root" || target.type === "consul-root") return;
  const connId = target.connectionId;
  if (!connId) return;

  const config = store.getConfig(connId);
  if (!config) return;

  // When forcing, bypass the cached children check so we reload from the
  // source. A stale schema cache otherwise serves children and triggers an
  // async background refresh that can replace nodes mid-flight, leaving the
  // tree without the target table by the time we search for it (issue #715).
  const force = opts?.force ?? false;
  const loadOptions = force ? { force: true } : undefined;

  if (target.type === "connection") return;

  // Ensure databases are loaded under the connection
  const connNode = findSidebarConnectionNode(store.treeNodes, connId);
  if (connNode && (force || !connNode.children || connNode.children.length === 0)) {
    try {
      if (config.db_type === "redis") {
        await store.loadRedisDatabases(connId, { showAll: true });
      } else if (config.db_type === "mongodb") {
        await store.loadMongoDatabases(connId);
      } else if (config.db_type === "dynamodb") {
        await store.loadDynamoDbTables(connId);
      } else if (config.db_type === "elasticsearch" || config.db_type === "easysearch" || config.db_type === "meilisearch" || config.db_type === "solr" || config.db_type === "couchdb") {
        await store.loadElasticsearchIndices(connId);
      } else if (config.db_type === "milvus") {
        // Milvus collections belong below a database, even during a forced locate retry.
        await store.loadMilvusDatabases(connId);
      } else if (config.db_type === "qdrant" || config.db_type === "weaviate" || config.db_type === "chromadb") {
        await store.loadVectorCollections(connId);
      } else if (config.db_type === "mqtt") {
        await store.loadMqttTopics(connId);
      } else if (config.db_type === "mq") {
        await store.loadMqTenants(connId, loadOptions);
      } else if (config.db_type === "nacos") {
        await store.loadNacosNamespaces(connId, loadOptions);
      } else {
        await store.loadDatabases(connId, loadOptions);
      }
    } catch {
      return;
    }
  }

  if (config.db_type === "mq" || config.db_type === "nacos" || config.db_type === "consul") return;
  if (!("database" in target) || !target.database) return;

  if (target.type === "redis-db") {
    if (!findNodePathForTarget(target, store.treeNodes)) await store.loadRedisDatabases(connId, { showAll: true });
    return;
  }
  if (target.type === "mongo-collection" || target.type === "mongo-gridfs") {
    // Huge database, collection and index lists mount one page; bring the target into view.
    if (config.db_type === "mongodb") await store.revealPagedDatabase(connId, target.database);
    if (force || !findNodePathForTarget(target, store.treeNodes)) await store.loadMongoCollections(connId, target.database);
    if (target.type === "mongo-collection" && !findNodePathForTarget(target, store.treeNodes)) {
      if (config.db_type === "mongodb") await store.revealPagedMongoCollection(connId, target.database, target.collectionName);
      else await store.revealPagedDocumentIndex(connId, target.collectionName);
    }
    return;
  }
  if (target.type === "vector-collection") {
    if (force || !findNodePathForTarget(target, store.treeNodes)) await store.loadVectorCollections(connId, target.database);
    return;
  }
  // Locating a database only needs its ancestors, not its entire object list.
  if (!opts?.requireDatabaseChildren && target.type === "query-context" && !target.schema && findNodePathForTarget(target, store.treeNodes)) return;

  const usesExactCatalogScope = target.type === "query-context" || target.type === "table";
  const targetCatalog = usesExactCatalogScope ? target.catalog : undefined;
  if (usesExactCatalogScope) {
    const catalogNode = findDorisCatalogNode(store.treeNodes, connId, targetCatalog);
    if (catalogNode && (force || !catalogNode.children || catalogNode.children.length === 0)) {
      try {
        await store.loadDorisCatalogDatabases(catalogNode, loadOptions);
      } catch {
        return;
      }
    }
  }

  // Find the database node
  const targetSchema = "schema" in target ? target.schema : undefined;
  const effectiveDbType = effectiveDatabaseTypeForConnection(config);
  if ((target.type === "table" || target.type === "query-context") && connectionUsesConnectionRootSchemaMode(config)) {
    const schemaName = targetSchema || target.database;
    if (!schemaName) return;
    if (!findSchemaNode(store.treeNodes, connId, schemaName, schemaName)) await store.revealPagedSchema(connId, schemaName, schemaName);
    const schemaNode = findSchemaNode(store.treeNodes, connId, schemaName, schemaName);
    if (!schemaNode) return;
    if (target.type === "query-context") return;
    if (force || !schemaNode.children || schemaNode.children.length === 0) {
      await store.loadTables(connId, schemaNode.database || schemaName, schemaNode.schema ?? schemaName, loadOptions);
    }
    await ensureTableObjectGroupsLoaded({ ...target, database: schemaNode.database || schemaName, schema: schemaNode.schema ?? schemaName }, loadOptions);
    return;
  }

  // A huge database list mounts one page; bring the target database into view first.
  if (!targetCatalog && !findDatabaseNode(store.treeNodes, connId, target.database, undefined, false)) await store.revealPagedDatabase(connId, target.database);
  const dbNode = findDatabaseNode(store.treeNodes, connId, target.database, targetCatalog, usesExactCatalogScope);
  if (!dbNode) return;
  if (targetCatalog) {
    if (!opts?.requireDatabaseChildren && target.type === "query-context" && !target.schema) return;
    if (force || (opts?.requireDatabaseChildren ? !store.canUseLoadedTreeNodeToggle(dbNode) : !dbNode.children?.length)) await store.loadDorisCatalogTables(dbNode, loadOptions);
    if (target.type === "table") await ensureTableObjectGroupsLoaded(target, loadOptions);
    return;
  }
  // Runtime Queries children do not mean that the database metadata was loaded.
  const databaseChildrenLoaded = opts?.requireDatabaseChildren ? store.canUseLoadedTreeNodeToggle(dbNode) : !!dbNode.children && dbNode.children.length > 0;
  const usesSchemaTree = (usesTreeSchemaMode(effectiveDbType) && !connectionUsesDatabaseObjectTreeMode(config)) || connectionShouldDiscoverJdbcSchemas(config);
  const shouldLoadSchemaTables = target.type === "table" && !!targetSchema && usesSchemaTree;
  // A huge schema list mounts one page; bring the target schema into view.
  const revealTargetSchema = async () => {
    if (targetSchema && !findSchemaNode(store.treeNodes, connId, target.database, targetSchema)) await store.revealPagedSchema(connId, target.database, targetSchema);
  };
  if (usesSchemaTree && databaseChildrenLoaded) await revealTargetSchema();
  if (!force && databaseChildrenLoaded && !shouldLoadSchemaTables) return;

  // Load database contents
  try {
    if (config.db_type === "sqlserver") {
      if (force || !databaseChildrenLoaded) {
        await store.loadSqlServerDatabaseObjects(connId, target.database, loadOptions);
      }
      if (targetSchema) {
        const schemaNode = findSchemaNode(store.treeNodes, connId, target.database, targetSchema);
        if (schemaNode && (force || !schemaNode.children || schemaNode.children.length === 0)) {
          await store.loadTables(connId, target.database, targetSchema, loadOptions);
        }
      }
    } else if (usesSchemaTree) {
      if (force || !databaseChildrenLoaded) {
        await store.loadSchemas(connId, target.database, loadOptions);
        await revealTargetSchema();
      }
      // If we have a schema, also load tables under that schema
      if (targetSchema) {
        const schemaNode = findSchemaNode(store.treeNodes, connId, target.database, targetSchema);
        if (schemaNode && (force || !schemaNode.children || schemaNode.children.length === 0)) {
          await store.loadTables(connId, target.database, targetSchema, loadOptions);
        }
      }
    } else {
      await store.loadTables(connId, target.database, undefined, loadOptions);
    }

    if (target.type === "table") {
      await ensureTableObjectGroupsLoaded(target, loadOptions);
    }
  } catch {
    // Node just won't have children loaded
  }
}

async function ensureTableObjectGroupsLoaded(target: Extract<ActiveTabSidebarTarget, { type: "table" }>, options?: { force?: boolean }) {
  const groups = findTableObjectGroupNodes(store.treeNodes, target);
  for (const group of groups) {
    if (!options?.force && group.children && group.children.length > 0) continue;
    await store.loadObjectGroupChildren(group, options);
  }
}

function findTableObjectGroupNodes(nodes: TreeNode[], target: Extract<ActiveTabSidebarTarget, { type: "table" }>): TreeNode[] {
  const matches: TreeNode[] = [];
  for (const node of nodes) {
    if (
      (node.type === "group-tables" || node.type === "group-dolt-system-tables" || node.type === "group-views" || node.type === "group-materialized-views") &&
      node.connectionId === target.connectionId &&
      sameTreeName(node.database, target.database) &&
      (node.catalog || undefined) === (target.catalog || undefined) &&
      (!target.schema || sameTreeName(node.schema, target.schema))
    ) {
      matches.push(node);
    }
    if (node.children) {
      matches.push(...findTableObjectGroupNodes(node.children, target));
    }
  }
  return matches;
}

function sameTreeName(left: string | undefined, right: string | undefined): boolean {
  return (left || "").toLowerCase() === (right || "").toLowerCase();
}

function findDorisCatalogNode(nodes: TreeNode[], connId: string, catalog: string | undefined): TreeNode | null {
  for (const node of nodes) {
    if (node.type === "doris-catalog" && node.connectionId === connId) {
      const matches = catalog ? sameTreeName(node.catalog, catalog) : isInternalDorisCatalog(node.catalogType, node.catalog);
      if (matches) return node;
    }
    if (node.children) {
      const found = findDorisCatalogNode(node.children, connId, catalog);
      if (found) return found;
    }
  }
  return null;
}

function findDatabaseNode(nodes: TreeNode[], connId: string, database: string, catalog?: string, exactCatalog = false): TreeNode | null {
  for (const node of nodes) {
    const catalogMatches = !exactCatalog || (catalog ? sameTreeName(node.catalog, catalog) : !node.catalog);
    if (node.type === "database" && node.connectionId === connId && sameTreeName(node.database, database) && catalogMatches) {
      return node;
    }
    if (node.children) {
      const found = findDatabaseNode(node.children, connId, database, catalog, exactCatalog);
      if (found) return found;
    }
  }
  return null;
}

function findSchemaNode(nodes: TreeNode[], connId: string, database: string, schema: string): TreeNode | null {
  for (const node of nodes) {
    if (node.type === "schema" && node.connectionId === connId && sameTreeName(node.database, database) && sameTreeName(node.schema || node.label, schema)) {
      return node;
    }
    if (node.children) {
      const found = findSchemaNode(node.children, connId, database, schema);
      if (found) return found;
    }
  }
  return null;
}

function onSearchToggle(node: TreeNode) {
  if (!isTreeSearchFiltering.value) return;
  const next = new Set(searchCollapsedIds.value);
  const expanded = new Set(searchExpandedIds.value);
  if (node.isExpanded) {
    next.add(node.id);
    expanded.delete(node.id);
    const collectDescendants = (children: readonly TreeNode[]) => {
      for (const child of children) {
        next.add(child.id);
        if (child.children?.length) collectDescendants(child.children);
      }
    };
    // A table reached through search has no children until its groups load;
    // expanding still has to clear its id, otherwise the collapse-all seed keeps
    // the freshly loaded children hidden and the row looks unexpandable (#13856).
    if (node.children?.length) collectDescendants(node.children);
  } else {
    next.delete(node.id);
    if (node.type === "group-partitions" || (keepInactiveVisible.value && node.children?.length)) expanded.add(node.id);
  }
  searchCollapsedIds.value = next;
  searchExpandedIds.value = expanded;
}

function onNodeToggled(node: TreeNode, expanded: boolean) {
  // Explicit cached toggles may act on a search copy; synchronize only the
  // expansion state, never replace the live subtree with projected children.
  syncSidebarTreeNodeExpansion(store.treeNodes, node, expanded);
  for (const pending of pendingSearchExpansions) {
    if (matchesSidebarActionTarget(pending.node, node)) pending.expanded = expanded;
    else if (!expanded && pending.node.isExpanded === false) pending.expanded = false;
  }
  if (isTreeSearchFiltering.value) return;
  sidebarLayoutMonitor.recordEvent({
    type: "expand-toggle",
    nodeId: node.id,
    label: node.label,
    nodeType: node.type,
    expanded,
  });
}

function handleTreeNodeToggled(node: TreeNode, expanded: boolean) {
  const restorePinnedFocus = !expanded && node.type === "connection" && stickyConnectionRowRef.value?.contains(document.activeElement);
  onNodeToggled(node, expanded);
  if (restorePinnedFocus) void focusSidebarTreeNode(node.id);
}

function clearSidebarContextMenu() {
  sidebarContextMenuTarget.value = null;
  sidebarContextMenuItems.value = [];
}

function openSidebarContextMenu(event: MouseEvent, node: TreeNode, openContextMenu: (event: MouseEvent, itemsOverride?: ContextMenuItem[]) => void) {
  event.preventDefault();
  event.stopPropagation();
  const target = createSidebarActionTarget(node);
  const items = sidebarTreeRuntime.buildContextMenu(node);
  const resolved = sidebarTreeRuntime.resolveContextMenu(node, items);
  sidebarContextMenuTarget.value = target;
  sidebarContextMenuItems.value = presentMenu(resolved instanceof Promise ? items : resolved, target.type);
  openContextMenu(event, sidebarContextMenuItems.value);

  // Each open owns a fresh snapshot, even when the same row is opened twice.
  // A late plugin response must never reopen a dismissed menu or replace another one.
  if (resolved instanceof Promise) {
    void resolved.then(
      (result) => {
        if (sidebarContextMenuTarget.value !== target || result === items) return;
        sidebarContextMenuItems.value = presentMenu(result, target.type);
        sidebarContextMenuRef.value?.updateItems(sidebarContextMenuItems.value);
      },
      () => {
        // Keep the built-in actions when resolution fails.
      },
    );
  }
}

function updateSidebarTreeItemDialogController(controller: Record<string, any> | null) {
  sidebarTreeItemDialogController.value = controller;
}

async function openSidebarInstallExtension(node: TreeNode) {
  sidebarInstallExtensionTarget.value = createSidebarActionTarget(node);
  await nextTick();
  sidebarInstallExtensionDialogRef.value?.show();
}

async function openSidebarExtensionDetails(node: TreeNode) {
  sidebarExtensionDetailsTarget.value = createSidebarActionTarget(node);
  await nextTick();
  sidebarExtensionDetailsDialogRef.value?.show();
}

function openSidebarServerTrigger(node: TreeNode) {
  sidebarServerTriggerTarget.value = createSidebarActionTarget(node);
  sidebarServerTriggerOpen.value = true;
}

/** With a server name the dialog shows its properties, otherwise it creates one. */
function openSidebarLinkedServer(node: TreeNode, server?: string) {
  if (!node.connectionId) return;
  sidebarLinkedServerConnectionId.value = node.connectionId;
  sidebarLinkedServerName.value = server;
  sidebarLinkedServerOpen.value = true;
}

/** Only this list changes, so nothing else is read again. */
async function refreshSidebarServerTriggers(connectionId: string) {
  const id = sqlServerServerTriggersNodeId(connectionId);
  const find = (nodes: readonly TreeNode[]): TreeNode | undefined => {
    for (const node of nodes) {
      const found = node.id === id ? node : node.children && find(node.children);
      if (found) return found;
    }
  };
  const node = find(store.treeNodes);
  if (node) await store.loadSqlServerServerTriggers(node, { force: true });
}

async function toggleSidebarServerTrigger({ connectionId, label: name, meta }: TreeNode) {
  const connection = connectionId && store.getConfig(connectionId);
  if (!connection) return;
  const { enabled } = meta as SqlServerServerTriggerInfo;
  const statement = sqlServerServerTriggerStatement(enabled ? "DISABLE" : "ENABLE", name);
  try {
    const done = await executeSqlServerCreate({ connection, database: "master", buildScript: () => ({ transactional: false, statements: [statement] }), source: t("tree.serverTrigger.title"), scope: "connection" });
    if (!done) return;
    toast(t(enabled ? "tree.serverTrigger.disableDone" : "tree.serverTrigger.enableDone", { name }), 3000);
    await refreshSidebarServerTriggers(connection.id);
  } catch (error) {
    toast(translateBackendError(t, error), 5000);
  }
}

function openSidebarServerTriggerDrop({ connectionId, label: name }: TreeNode) {
  if (!connectionId) return;
  sidebarServerObjectDrop.value = {
    connectionId,
    title: t("tree.serverTrigger.dropTitle"),
    message: t("tree.serverTrigger.dropMessage", { name }),
    statement: sqlServerServerTriggerStatement("DROP", name),
    done: t("tree.serverTrigger.dropped", { name }),
    refresh: () => refreshSidebarServerTriggers(connectionId),
  };
  sidebarServerObjectDropOpen.value = true;
}

/** Another login or option can show other catalogs; a server that was never expanded has nothing to refresh. */
async function refreshSidebarLinkedServer(connectionId: string, server: string) {
  const find = (nodes: readonly TreeNode[]): TreeNode | undefined => {
    for (const node of nodes) {
      if (node.connectionId && node.connectionId !== connectionId) continue;
      if (node.type === "linked-server" && node.linkedServer === server) return node;
      const child = node.children && find(node.children);
      if (child) return child;
    }
  };
  const node = find(store.treeNodes);
  if (!node?.children?.length) return;
  const { isExpanded } = node;
  try {
    await store.loadSqlServerLinkedServerCatalogs(node, { force: true });
    // Loading opens the node, which only the user should do here.
    node.isExpanded = isExpanded;
  } catch (error) {
    toast(translateBackendError(t, error), 5000);
  }
}

async function testSidebarLinkedServer({ connectionId, linkedServer }: TreeNode) {
  if (!connectionId || !linkedServer) return;
  toast(t("tree.linkedServer.testing", { name: linkedServer }), 3000);
  const { ok, message } = await testLinkedServer(t, connectionId, linkedServer);
  toast(message, ok ? 3000 : 10000);
}

function openSidebarLinkedServerDrop({ connectionId, linkedServer: name }: TreeNode) {
  if (!connectionId || !name) return;
  sidebarServerObjectDrop.value = {
    connectionId,
    title: t("tree.linkedServer.dropTitle"),
    message: t("tree.linkedServer.dropMessage", { name }),
    statement: dropLinkedServerStatement(name),
    done: t("tree.linkedServer.dropped", { name }),
    refresh: () => store.loadSqlServerLinkedServers(connectionId, { force: true }),
  };
  sidebarServerObjectDropOpen.value = true;
}

async function openSidebarEventTriggerDetails(node: TreeNode) {
  sidebarEventTriggerDetailsTarget.value = createSidebarActionTarget(node);
  await nextTick();
  sidebarEventTriggerDetailsDialogRef.value?.show();
  // 打开详情时静默拉取最新事件触发器数据，只更新当前节点的 meta 与对话框，
  // 不重建整个侧边栏列表（避免每次打开都强制刷新触发器列表）。
  if (!node.connectionId || !node.database) return;
  try {
    const triggers = await listEventTriggers(node.connectionId, node.database);
    const fresh = triggers.find((et) => et.name === node.label);
    if (fresh) {
      node.meta = fresh;
      sidebarEventTriggerDetailsTarget.value = createSidebarActionTarget({ ...node, meta: fresh });
    }
  } catch {
    // 拉取失败时保留首次打开的缓存值。
  }
}

function beginSidebarAction(): number {
  sidebarActionGeneration += 1;
  sidebarDdlOpen.value = false;
  sidebarDatabaseDdlOpen.value = false;
  sidebarElasticsearchIndexMetadataOpen.value = false;
  sidebarObjectSourceOpen.value = false;
  sidebarPostgresSequenceOpen.value = false;
  sidebarProcedureOpen.value = false;
  sidebarOracleDatabaseLinksTarget.value = null;
  sidebarVisibleDatabasesOpen.value = false;
  sidebarVisibleSchemasOpen.value = false;
  sidebarVisibleNacosNamespacesOpen.value = false;
  sidebarTableNameFilterOpen.value = false;
  sidebarDdlTarget.value = null;
  sidebarDatabaseDdlTarget.value = null;
  createIndexConnectionId.value = null;
  sidebarElasticsearchIndexMetadataTarget.value = null;
  sidebarObjectSourceTarget.value = null;
  sundbSequence.value = undefined;
  sidebarPostgresSequenceTarget.value = null;
  sidebarProcedureTarget.value = null;
  sidebarVisibleDatabasesTarget.value = null;
  sidebarVisibleSchemasTarget.value = null;
  sidebarVisibleNacosNamespacesTarget.value = null;
  sidebarTableNameFilterTarget.value = null;
  return sidebarActionGeneration;
}

function tableDdlObjectTypeForSidebarNode(type: TreeNodeType): ObjectSourceKind | undefined {
  if (type === "view") return "VIEW";
  if (type === "materialized_view") return "MATERIALIZED_VIEW";
  return undefined;
}

function openSidebarDdl(node: TreeNode) {
  if (!node.connectionId || !hasTreeNodeDatabaseContext(node)) return;
  beginSidebarAction();
  sidebarDdlTarget.value = createSidebarActionTarget(node);
  sidebarDdlOpen.value = true;
}

function openSidebarDatabaseDdl(node: TreeNode) {
  if (!node.connectionId || !node.database) return;
  beginSidebarAction();
  sidebarDatabaseDdlTarget.value = createSidebarActionTarget(node);
  sidebarDatabaseDdlOpen.value = true;
}

function openSidebarStructurePeek(node: TreeNode) {
  if (!node.connectionId || !hasTreeNodeDatabaseContext(node)) return;
  beginSidebarAction();
  void openSidebarStructurePeekState(createSidebarActionTarget(node));
}

function openSidebarDdlForSelection(): boolean {
  const selectedNodeId = store.selectedTreeNodeId;
  const node = selectedNodeId ? flatTreeIndex.value.nodeById.get(selectedNodeId) : null;
  if (!node || !sidebarNodeSupportsDdlView(node)) return false;
  void sidebarTreeRuntimeHostRef.value?.openDdlForSelection?.(node, store.selectedTreeNodeIds);
  return true;
}

function openSidebarTableStructureForSelection(): boolean {
  const selectedNodeId = store.selectedTreeNodeId;
  const node = selectedNodeId ? flatTreeIndex.value.nodeById.get(selectedNodeId) : null;
  if (!node) return false;
  return sidebarTreeRuntimeHostRef.value?.openStructureEditorForSelection?.(node) ?? false;
}

function requestSelectedSidebarRefresh(): boolean {
  const selectedNodeId = store.selectedTreeNodeId;
  const node = selectedNodeId ? flatTreeIndex.value.nodeById.get(selectedNodeId) : null;
  if (node && sidebarTreeRuntimeHostRef.value?.refreshNode?.(node)) {
    return true;
  }
  void refreshAllSidebarTree();
  return true;
}

async function refreshAllSidebarTree() {
  try {
    await store.reloadFromDisk();
    await store.refreshAllTree();
  } catch (e: any) {
    toast(t("connection.connectFailed", { message: translateBackendError(t, e) }), 5000);
  }
}

function openElasticsearchCreateIndex(connectionId: string) {
  beginSidebarAction();
  createIndexConnectionId.value = connectionId;
}

function openCreateIndexRequest(index: string, request: string) {
  const connectionId = createIndexConnectionId.value;
  if (connectionId && store.getConfig(connectionId)?.db_type === "elasticsearch") {
    queryStore.createTab(connectionId, "default", `PUT /${index}`, "query", undefined, request, undefined, { forceNew: true });
  }
  createIndexConnectionId.value = null;
}

function openSidebarElasticsearchIndexMetadata(node: TreeNode, kind: ElasticsearchIndexMetadataKind) {
  if (!node.connectionId) return;
  beginSidebarAction();
  sidebarElasticsearchIndexMetadataTarget.value = { node: createSidebarActionTarget(node), kind };
  sidebarElasticsearchIndexMetadataOpen.value = true;
}

function openSidebarObjectSource(node: TreeNode, initialEditing: boolean, initialSection?: ObjectDetailsSection, createTrigger?: SidebarActionRequest<OracleTriggerSqlBinding>) {
  if (!node.connectionId || !hasTreeNodeDatabaseContext(node) || !objectSourceTargetForTreeNode(node)) return;
  // TYPE/TYPE_BODY only have a source implementation on Xugu; PostgreSQL-family
  // connections list user-defined types without a CREATE TYPE getter this cycle.
  if ((node.type === "type" || node.type === "type-body") && !supportsTypeObjectSource(store.getConfig(node.connectionId)?.db_type)) return;
  const target = createSidebarActionTarget(node);
  beginSidebarAction();
  // issue #9035：弹窗立即挂载。此前先 await ensureConnected 再开弹窗，这段时间
  // 界面上没有任何反馈；现在连接与取源都在弹窗自身的加载态之内完成。
  sidebarObjectSourceTarget.value = { node: target, initialEditing, initialSection, createTrigger };
  sidebarObjectSourceOpen.value = true;
}

function openSundbSequence(node: TreeNode, ddl = false) {
  if (!node.connectionId || store.getConfig(node.connectionId)?.db_type !== "sundb") return;
  beginSidebarAction();
  sundbSequence.value = { node, ddl };
}
async function refreshSundbSequence() {
  const node = sundbSequence.value?.node;
  if (!node?.connectionId || node.database == null) return;
  const scope = { connectionId: node.connectionId, database: node.database, schema: node.schema, catalog: node.catalog };
  invalidateObjectBrowserRowsCache(scope);
  window.dispatchEvent(new CustomEvent("dbx-refresh-object-browser", { detail: scope }));
  try {
    await store.refreshObjectListTreeNode(node.connectionId, node.database, node.schema, node.catalog);
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e), 5000);
  }
}

function closeSundbSequence() {
  const id = sundbSequence.value?.node.id;
  sundbSequence.value = undefined;
  restoreSidebarTreeFocusAfterDialog(id);
}

function openSidebarPostgresSequence(node: TreeNode, fallbackToSource?: () => void) {
  if (node.type !== "sequence" || node.postgresSequenceExactIdentity !== true || !node.objectName || !node.connectionId || !node.database || !node.schema || store.getConfig(node.connectionId)?.db_type !== "postgres") return;
  const target = createSidebarActionTarget(node);
  beginSidebarAction();
  sidebarPostgresSequenceTarget.value = target;
  sidebarPostgresSequenceFallback.value = fallbackToSource;
  sidebarPostgresSequenceOpen.value = true;
}

function openSidebarPostgresSequenceSource() {
  if (!sidebarPostgresSequenceOpen.value) return;
  sidebarPostgresSequenceOpen.value = false;
  sidebarPostgresSequenceFallback.value?.();
}

function openSidebarSettings(initialTab: string) {
  emit("open-settings", initialTab);
}

function openSidebarOracleDatabaseLinks(node: TreeNode) {
  if (!node.connectionId) return;
  beginSidebarAction();
  sidebarOracleDatabaseLinksTarget.value = { connectionId: node.connectionId, database: node.database || "", name: node.type === "oracle-db-link" ? node.label : undefined, owner: node.schema };
}

function openSidebarProcedure(node: TreeNode) {
  if (node.type !== "procedure" || !node.connectionId || !hasTreeNodeDatabaseContext(node)) return;
  beginSidebarAction();
  sidebarProcedureTarget.value = createSidebarActionTarget(node);
  sidebarProcedureOpen.value = true;
}

function openSidebarData(node: TreeNode, requireSelection: boolean, openMode: "default" | "new-tab", runner: (node: TreeNode, request: SidebarDataOpenRequest) => Promise<void>) {
  const target = createSidebarActionTarget(node);
  runSidebarDataOpenImmediately(
    {
      connectionKey: target.connectionId || target.id,
      targetKey: target.id,
      // Explicit new-tab opens are intentional independent work; ordinary
      // navigation keeps latest-request-wins behavior.
      supersede: openMode !== "new-tab",
    },
    (request) => {
      if (requireSelection && store.selectedTreeNodeId !== target.id) return;
      return runner(target, request);
    },
  );
}

function openSidebarVisibleDatabases(node: TreeNode) {
  if (node.type !== "connection" || !node.connectionId) return;
  beginSidebarAction();
  sidebarVisibleDatabasesTarget.value = createSidebarActionTarget(node);
  sidebarVisibleDatabasesOpen.value = true;
}

function openSidebarVisibleSchemas(node: TreeNode) {
  if ((node.type !== "connection" && node.type !== "database") || !node.connectionId) return;
  const database = node.type === "database" ? node.database : store.getConfig(node.connectionId)?.database;
  if (database == null) return;
  beginSidebarAction();
  sidebarVisibleSchemasTarget.value = createSidebarActionTarget({ ...node, database });
  sidebarVisibleSchemasOpen.value = true;
}

function openSidebarVisibleNacosNamespaces(node: TreeNode) {
  if (node.type !== "connection" || !node.connectionId || store.getConfig(node.connectionId)?.db_type !== "nacos") return;
  beginSidebarAction();
  sidebarVisibleNacosNamespacesTarget.value = createSidebarActionTarget(node);
  sidebarVisibleNacosNamespacesOpen.value = true;
}

function tableNameFilterScopeForNode(node: TreeNode): string | null {
  if (!node.connectionId || !hasTreeNodeDatabaseContext(node)) return null;
  return store.tableNameFilterScopeKey({
    connectionId: node.connectionId,
    database: node.database,
    schema: node.type === "database" ? undefined : node.schema,
    nodeKind: node.type,
    catalog: node.catalog,
  });
}

const tableNameFilterSources = computed(() => {
  const target = sidebarTableNameFilterTarget.value;
  const targetKey = target && tableNameFilterScopeForNode(target);
  if (!target || !targetKey) return [];
  return Object.keys(store.sidebarTableNameFilters)
    .flatMap((key) => {
      if (key === targetKey) return [];
      const parts = parseSidebarObjectNameFilterScopeKey(key);
      if (!parts || parts.kind !== target.type) return [];
      const connection = store.getConfig(parts.connectionId);
      if (!connection) return [];
      const label = [connection.name, parts.catalog, parts.database, parts.schema].filter(Boolean).join(" / ");
      return [{ key, label }];
    })
    .sort((left, right) => left.label.localeCompare(right.label));
});

function copySidebarTableNameFilterDraft(event: Event) {
  const select = event.currentTarget as HTMLSelectElement;
  const source = store.sidebarTableNameFilters[select.value];
  select.value = "";
  if (!source) return;
  tableNameFilterIncludeDraft.value = source.includePatterns.join("\n");
  tableNameFilterExcludeDraft.value = source.excludePatterns.join("\n");
}

function patternsFromDraft(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((pattern) => pattern.trim())
    .filter(Boolean);
}

function openSidebarTableNameFilters(node: TreeNode) {
  const scopeKey = tableNameFilterScopeForNode(node);
  if (!scopeKey) return;
  beginSidebarAction();
  sidebarTableNameFilterTarget.value = createSidebarActionTarget(node);
  const filter = store.sidebarTableNameFilters[scopeKey];
  tableNameFilterIncludeDraft.value = filter?.includePatterns.join("\n") ?? "";
  tableNameFilterExcludeDraft.value = filter?.excludePatterns.join("\n") ?? "";
  sidebarTableNameFilterOpen.value = true;
}

async function saveSidebarTableNameFilters() {
  const target = sidebarTableNameFilterTarget.value;
  if (!target) return;
  const scopeKey = tableNameFilterScopeForNode(target);
  if (!scopeKey) return;
  const filter: TableNameFilter = {
    includePatterns: patternsFromDraft(tableNameFilterIncludeDraft.value),
    excludePatterns: patternsFromDraft(tableNameFilterExcludeDraft.value),
  };
  const revision = store.setSidebarTableNameFilter(scopeKey, filter);
  sidebarTableNameFilterOpen.value = false;
  const currentTarget = findSidebarActionTarget(store.treeNodes, target);
  if (currentTarget) {
    try {
      await store.refreshTreeNodeForTableNameFilter(currentTarget, scopeKey, revision);
    } catch (error: any) {
      toast(error?.message || String(error), 5000);
    }
  }
}

function clearSidebarTableNameFilters() {
  tableNameFilterIncludeDraft.value = "";
  tableNameFilterExcludeDraft.value = "";
}

function openSidebarProcedureSql(sql: string) {
  const target = sidebarProcedureTarget.value;
  if (!target?.connectionId || !hasTreeNodeDatabaseContext(target) || !sql) return;
  const tabId = queryStore.createTab(target.connectionId, target.database, `Execute - ${target.label}`, "query", target.schema, undefined, target.catalog);
  queryStore.updateSql(tabId, sql);
}

async function executeSidebarProcedureSql(sql: string) {
  const target = sidebarProcedureTarget.value;
  if (!target?.connectionId || !hasTreeNodeDatabaseContext(target) || !sql) return;
  const tabId = queryStore.createTab(target.connectionId, target.database, `Execute - ${target.label}`, "query", target.schema, undefined, target.catalog);
  queryStore.updateSql(tabId, sql);
  await queryStore.executeTabSql(tabId, sql);
}

async function refreshSidebarActionTarget() {
  const target = sidebarObjectSourceTarget.value?.createTrigger?.target || sidebarObjectSourceTarget.value?.node || sidebarPostgresSequenceTarget.value || sidebarDdlTarget.value || sidebarInstallExtensionTarget.value;
  if (!target) return;
  const currentTarget = findSidebarActionTarget(store.treeNodes, target);
  if (!currentTarget) return;
  try {
    await store.refreshTreeNode(currentTarget);
  } catch (error: any) {
    toast(error?.message || String(error), 5000);
  }
}

watch(sidebarDdlOpen, (open) => {
  if (!open) sidebarDdlTarget.value = null;
});

watch(sidebarDatabaseDdlOpen, (open) => {
  if (!open) sidebarDatabaseDdlTarget.value = null;
});

watch(sidebarElasticsearchIndexMetadataOpen, (open) => {
  if (!open) sidebarElasticsearchIndexMetadataTarget.value = null;
});

watch(sidebarObjectSourceOpen, (open) => {
  if (!open) {
    const nodeId = sidebarObjectSourceTarget.value?.createTrigger?.target.id || sidebarObjectSourceTarget.value?.node.id;
    sidebarObjectSourceTarget.value = null;
    restoreSidebarTreeFocusAfterDialog(nodeId);
  }
});

watch(sidebarPostgresSequenceOpen, (open) => {
  if (!open) {
    const nodeId = sidebarPostgresSequenceTarget.value?.id;
    sidebarPostgresSequenceTarget.value = null;
    sidebarPostgresSequenceFallback.value = undefined;
    restoreSidebarTreeFocusAfterDialog(nodeId);
  }
});

watch(sidebarProcedureOpen, (open) => {
  if (!open) {
    const nodeId = sidebarProcedureTarget.value?.id;
    sidebarProcedureTarget.value = null;
    restoreSidebarTreeFocusAfterDialog(nodeId);
  }
});

watch(sidebarVisibleDatabasesOpen, (open) => {
  if (!open) {
    const nodeId = sidebarVisibleDatabasesTarget.value?.id;
    sidebarVisibleDatabasesTarget.value = null;
    restoreSidebarTreeFocusAfterDialog(nodeId);
  }
});

watch(sidebarVisibleSchemasOpen, (open) => {
  if (!open) {
    const nodeId = sidebarVisibleSchemasTarget.value?.id;
    sidebarVisibleSchemasTarget.value = null;
    restoreSidebarTreeFocusAfterDialog(nodeId);
  }
});

watch(sidebarVisibleNacosNamespacesOpen, (open) => {
  if (!open) {
    const nodeId = sidebarVisibleNacosNamespacesTarget.value?.id;
    sidebarVisibleNacosNamespacesTarget.value = null;
    restoreSidebarTreeFocusAfterDialog(nodeId);
  }
});

watch(sidebarTableNameFilterOpen, (open) => {
  if (!open) {
    const nodeId = sidebarTableNameFilterTarget.value?.id;
    sidebarTableNameFilterTarget.value = null;
    restoreSidebarTreeFocusAfterDialog(nodeId);
  }
});

function collapseAllTreeNodes() {
  store.collapseAllTreeNodes();
  for (const pending of pendingSearchExpansions) pending.expanded = false;
  // 与 onSearchToggle 一致：scope-only 过滤也要填充 searchCollapsedIds，
  // 否则 filteredNodes 会用空集合把所有分组重建成展开态，“全部折叠”空操作。
  if (isTreeSearchFiltering.value) {
    searchCollapsedIds.value = new Set(flatTreeIndex.value.expandableNodeIds);
  }
}

function currentTreeScroller(): HTMLElement | null {
  return ((useVirtualTree.value ? treeScrollerRef.value?.$el : plainTreeScrollerRef.value) as HTMLElement | undefined) ?? null;
}

async function selectActiveTabSidebarNode(options: { scroll: boolean }): Promise<boolean> {
  if (!settingsStore.editorSettings.autoSelectActiveSidebarNode) return false;
  const tab = activeTab.value;
  if (!tab) return false;

  let match = findSidebarNodeForActiveTab(tab, flatNodes.value);
  if (!match) {
    const target = activeTabSidebarTarget(tab);
    const nodePath = target ? findNodePathForTarget(target, store.treeNodes) : null;
    if (nodePath && nodePath.length > 0) {
      expandSidebarNodePath(nodePath);
      await nextTick();
      if (activeTab.value?.id !== tab.id) return false;
      match = findSidebarNodeForActiveTab(tab, flatNodes.value);
    }
  }
  if (!match) return false;
  if (activeTab.value?.id !== tab.id) return false;

  if (store.connectionMultiSelectActive || store.selectedTreeNodeId !== match.id || store.treeSelectionAnchorId !== match.id || store.selectedTreeNodeIds.length !== 1 || store.selectedTreeNodeIds[0] !== match.id) {
    store.selectedTreeNodeId = match.id;
    store.selectedTreeNodeIds = [match.id];
    store.treeSelectionAnchorId = match.id;
    store.connectionMultiSelectActive = false;
  }
  if (!options.scroll) return true;

  await nextTick();

  if (activeTab.value?.id !== tab.id || !settingsStore.editorSettings.autoSelectActiveSidebarNode) return false;
  const index = flatTreeIndex.value.flatNodeIndexById.get(match.id) ?? -1;
  const scroller = currentTreeScroller();
  if (!scroller || index < 0) return true;

  const nextScrollTop = scrollTopForSidebarNode({
    index,
    currentScrollTop: scroller.scrollTop,
    viewportHeight: scroller.clientHeight,
    scrollHeight: scroller.scrollHeight,
    rowTop: sidebarRowOffset(index),
    rowHeight: flatNodes.value[index]?.size ?? sidebarTreeRowHeight.value,
    topOcclusionHeight: topOcclusionHeightForSidebarNode(match.id),
  });
  if (nextScrollTop !== scroller.scrollTop) {
    scroller.scrollTop = nextScrollTop;
  }
  return true;
}

// The reveal must settle: re-running it on every flatNodes change (expansion, collapse, async
// loads after it landed) re-expanded whatever the user had just collapsed (#13839, #13849).
// Pending stays true across flatNodes-only fires until the target is found, so async tree
// loads still complete the reveal started by a tab switch or a setting toggle.
const activeTabRevealTracker = new ActiveTabSidebarRevealTracker();

watch(
  [() => activeTab.value?.id ?? null, flatNodes, () => settingsStore.editorSettings.autoSelectActiveSidebarNode],
  ([activeTabId, _nodes, autoSelectEnabled], [previousActiveTabId, _previousNodes, previousAutoSelectEnabled]) => {
    const trigger = activeTabRevealTracker.onWatchTrigger({
      activeTabId,
      previousActiveTabId,
      autoSelectEnabled,
      previousAutoSelectEnabled,
    });
    if (!trigger.run) return;
    void selectActiveTabSidebarNode({ scroll: trigger.scroll }).then((found) => activeTabRevealTracker.onSettled(found, activeTabId));
  },
  { flush: "post" },
);

let latestLocalTableSearchFocusRequestId = 0;

function focusGlobalSearch(): boolean {
  const input = searchInputRef.value;
  if (!input) return false;
  input.focus();
  input.select();
  return true;
}

function findLocalTableSearchInput(parent: TreeNode): HTMLInputElement | null {
  const root = rootRef.value;
  if (!root) return null;
  const directInput = root.querySelector<HTMLInputElement>(`[data-sidebar-table-search-parent-id="${CSS.escape(parent.id)}"]`);
  if (directInput) return directInput;
  if (parent.children) {
    const tableGroup = parent.children.find((c) => c.type === "group-tables");
    if (tableGroup) {
      const groupInput = root.querySelector<HTMLInputElement>(`[data-sidebar-table-search-parent-id="${CSS.escape(tableGroup.id)}"]`);
      if (groupInput) return groupInput;
    }
  }
  return null;
}

function focusSearch(target: Element | null = null): boolean {
  const focusRequestId = ++latestLocalTableSearchFocusRequestId;
  const tableSearchControl = target?.closest<HTMLElement>("[data-sidebar-table-search-control]");
  if (tableSearchControl) {
    const input = tableSearchControl.querySelector<HTMLInputElement>("[data-sidebar-table-search-parent-id]");
    if (input) {
      input.focus();
      input.select();
      return true;
    }
  }

  // Preserve user's setting: do not overwrite editorSettings.sidebarTableSearchEnabled on Ctrl+F
  if (!settingsStore.editorSettings.sidebarTableSearchEnabled) {
    return focusGlobalSearch();
  }

  const targetNodeId = target?.closest<HTMLElement>("[data-node-id]")?.dataset.nodeId;
  const activeNodeId = targetNodeId || store.selectedTreeNodeId || findSidebarNodeForActiveTab(activeTab.value, flatNodes.value)?.id || null;
  const searchParent = resolveLocalTableSearchParent(store.treeNodes, activeNodeId, settingsStore.editorSettings.sidebarObjectDisplay);

  if (!searchParent) {
    return focusGlobalSearch();
  }

  const existingInput = findLocalTableSearchInput(searchParent);
  if (existingInput) {
    existingInput.focus();
    existingInput.select();
    return true;
  }

  if (!searchParent.isExpanded) {
    sidebarTreeRuntimeHostRef.value?.toggleNode(searchParent);
  }

  const initialTabId = activeTab.value?.id ?? null;
  const initialTargetNodeId = activeNodeId;

  void (async () => {
    const timeoutAt = Date.now() + 2500;
    let attempts = 0;
    const maxAttempts = 150;

    const isStale = () => {
      if (!settingsStore.editorSettings.sidebarTableSearchEnabled) return true;
      if (focusRequestId !== latestLocalTableSearchFocusRequestId) return true;
      if ((activeTab.value?.id ?? null) !== initialTabId) return true;
      const currentActiveNodeId = store.selectedTreeNodeId || findSidebarNodeForActiveTab(activeTab.value, flatNodes.value)?.id || null;
      if (initialTargetNodeId && currentActiveNodeId && currentActiveNodeId !== initialTargetNodeId) return true;
      return false;
    };

    while (attempts++ < maxAttempts && Date.now() < timeoutAt) {
      await nextTick();
      if (isStale()) return;

      const currentParent = resolveLocalTableSearchParent(store.treeNodes, initialTargetNodeId, settingsStore.editorSettings.sidebarObjectDisplay) ?? searchParent;
      const effectiveParent = currentParent.type === "group-tables" ? currentParent : settingsStore.editorSettings.sidebarObjectDisplay === "grouped" ? (currentParent.children?.find((c) => c.type === "group-tables") ?? currentParent) : currentParent;

      if (settingsStore.editorSettings.sidebarObjectDisplay === "grouped" && effectiveParent.type === "group-tables" && !effectiveParent.isExpanded) {
        sidebarTreeRuntimeHostRef.value?.toggleNode(effectiveParent);
      }

      const searchControlNodeId = tableSearchControlId(effectiveParent.id);

      if (flatTreeIndex.value.flatNodeIndexById.has(searchControlNodeId)) {
        await scrollToSidebarNode(searchControlNodeId);
        await waitForSidebarRenderFrame();
        if (isStale()) return;

        const input = rootRef.value?.querySelector<HTMLInputElement>(`[data-sidebar-table-search-parent-id="${CSS.escape(effectiveParent.id)}"]`);
        if (input) {
          input.focus();
          input.select();
          return;
        }
      }

      // Check if loading has finished and the scope has no searchable tables
      const isLoading = currentParent.isLoading || (currentParent.children === undefined && currentParent.isExpanded);
      if (!isLoading && currentParent.children !== undefined) {
        const hasSearchableTables = settingsStore.editorSettings.sidebarObjectDisplay === "grouped" ? effectiveParent.type === "group-tables" && (effectiveParent.children === undefined || parentHasSearchableTableList(effectiveParent)) : parentHasSearchableTableList(currentParent);

        if (!hasSearchableTables) {
          break;
        }
      }

      await waitForSidebarRenderFrame();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    if (!isStale()) {
      focusGlobalSearch();
    }
  })();

  return true;
}

function recordSearch() {
  if (quickLocateActive.value) return;
  if (!regexMode.value || !compileSearchRegex(searchQuery.value).invalid) searchHistory.value?.record(searchQuery.value);
}

function selectSearchHistory(query: string) {
  searchQuery.value = query;
  focusSearchAtEnd();
}

function onSearchKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || quickLocate.onKeydown(event)) return;
  if (event.key === "Enter" && !event.isComposing) {
    recordSearch();
    const node = firstSidebarSearchMatchDataNode(visibleNodes.value, hasActiveSidebarSearch(searchQuery.value, store.sidebarTableSearchQueries));
    if (node) {
      event.preventDefault();
      sidebarTreeRuntimeHostRef.value?.handleRowClick(node, 1);
    }
    return;
  }
  if (!isCancelSearchShortcut(event)) return;
  event.preventDefault();
  searchQuery.value = "";
}

function focusSearchAtEnd() {
  nextTick(() => {
    const input = searchInputRef.value;
    if (!input) return;
    input.focus();
    const end = input.value.length;
    input.setSelectionRange(end, end);
  });
}

function onWindowKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented) return;
  if (localTableSearchFocusPending) return;
  if (sidebarShortcutTargetIsActive(event.target)) {
    if (sidebarShortcutTargetAllowsAppShortcut(event.target) && isEditConnectionShortcut(event)) {
      if (requestSelectedConnectionEdit()) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (sidebarShortcutTargetAllowsAppShortcut(event.target) && isDisconnectConnectionShortcut(event)) {
      if (requestSelectedConnectionDisconnect()) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (sidebarShortcutTargetAllowsAppShortcut(event.target) && isCopySidebarSelectionShortcut(event, settingsStore.editorSettings.shortcuts)) {
      if (copySelectedSidebarNames()) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (sidebarShortcutTargetAllowsAppShortcut(event.target) && isPasteSidebarSelectionShortcut(event, settingsStore.editorSettings.shortcuts)) {
      if (requestSelectedSidebarPaste()) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (sidebarShortcutTargetAllowsAppShortcut(event.target) && isViewTableDdlShortcut(event, settingsStore.editorSettings.shortcuts)) {
      if (openSidebarDdlForSelection()) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (sidebarShortcutTargetAllowsAppShortcut(event.target) && isEditSidebarTableStructureShortcut(event, settingsStore.editorSettings.shortcuts)) {
      if (openSidebarTableStructureForSelection()) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (!event.repeat && !event.isComposing && !event.getModifierState("AltGraph") && sidebarShortcutTargetAllowsAppShortcut(event.target) && isCreateSidebarTableShortcut(event, settingsStore.editorSettings.shortcuts)) {
      const selectedNodeId = store.selectedTreeNodeId;
      const node = selectedNodeId ? flatTreeIndex.value.nodeById.get(selectedNodeId) : undefined;
      if (node && store.selectedTreeNodeIds.length === 1 && sidebarTreeRuntimeHostRef.value?.createTableForSelection?.(node)) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (!event.repeat && sidebarShortcutTargetAllowsAppShortcut(event.target) && isCreateSidebarDatabaseShortcut(event, settingsStore.editorSettings.shortcuts)) {
      const selectedNodeId = store.selectedTreeNodeId;
      const node = selectedNodeId ? flatTreeIndex.value.nodeById.get(selectedNodeId) : undefined;
      if (node && store.selectedTreeNodeIds.length === 1 && sidebarTreeRuntimeHostRef.value?.createDatabaseForSelection?.(node)) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (sidebarShortcutTargetAllowsAppShortcut(event.target) && isRefreshDataShortcut(event, settingsStore.editorSettings.shortcuts)) {
      if (requestSelectedSidebarRefresh()) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (sidebarShortcutTargetAllowsAppShortcut(event.target) && isFocusSearchShortcut(event, settingsStore.editorSettings.shortcuts)) {
      if (focusSearch(event.target instanceof Element ? event.target : null)) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
  }

  if (!pointerInsideTree.value || isEditableSidebarTypeSearchTarget(event.target) || isEditableSidebarTypeSearchTarget(document.activeElement)) return;
  if (isCancelSearchShortcut(event)) {
    if (!searchQuery.value) return;
    event.preventDefault();
    searchQuery.value = "";
    focusSearchAtEnd();
    return;
  }
  const nextQuery = sidebarTypeSearchNextQuery(searchQuery.value, event);
  if (nextQuery == null) return;
  event.preventDefault();
  searchQuery.value = nextQuery;
  focusSearchAtEnd();
}

function sidebarShortcutTargetIsActive(target: EventTarget | null): boolean {
  const root = rootRef.value;
  if (!root) return false;
  if (target instanceof Node && root.contains(target)) return true;
  const active = document.activeElement;
  return pointerInsideTree.value && (!active || active === document.body || root.contains(active));
}

function sidebarShortcutTargetAllowsAppShortcut(target: EventTarget | null): boolean {
  if (sidebarDialogOpen()) return false;
  if (!(target instanceof HTMLElement)) return true;
  if (target.closest('[role="dialog"], [role="alertdialog"]')) return false;
  return !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target.isContentEditable || !!target.closest("[contenteditable='true'], [role='textbox']"));
}

function selectedSidebarNodesInVisibleOrder(): TreeNode[] {
  const selectedIds = new Set(store.selectedTreeNodeIds);
  return visibleNodes.value.filter((node) => selectedIds.has(node.id));
}

function isEditConnectionShortcut(event: KeyboardEvent): boolean {
  return isEditSidebarConnectionShortcut(event, settingsStore.editorSettings.shortcuts);
}

function isDisconnectConnectionShortcut(event: KeyboardEvent): boolean {
  return isDisconnectSidebarConnectionShortcut(event, settingsStore.editorSettings.shortcuts);
}

function requestSelectedConnectionEdit(): boolean {
  const selectedNodeId = store.selectedTreeNodeId;
  const currentNode = selectedNodeId ? flatTreeIndex.value.nodeById.get(selectedNodeId) : null;
  if (!currentNode) return false;
  const editTarget = selectedConnectionEditTarget(currentNode, selectedSidebarNodesInVisibleOrder());
  if (!editTarget) return false;
  store.startEditing(editTarget.connectionId);
  return true;
}

function requestSelectedConnectionDisconnect(): boolean {
  const selectedNodeId = store.selectedTreeNodeId;
  const currentNode = selectedNodeId ? flatTreeIndex.value.nodeById.get(selectedNodeId) : null;
  if (!currentNode) return false;
  const targets = selectedConnectionDisconnectTargets(currentNode, selectedSidebarNodesInVisibleOrder());
  const connectedTargets = targets.filter((target) => store.connectedIds.has(target.connectionId));
  if (connectedTargets.length > 0) {
    const connectionIds = connectedTargets.map((target) => target.connectionId);
    void disconnectSidebarConnections(connectionIds, (connectionId) => store.disconnect(connectionId)).then((result) => {
      const message = sidebarDisconnectToast(result, connectionIds.length, (connectionId) => store.getConfig(connectionId)?.name || connectionId);
      toast(t(message.key, message.values), message.timeout);
    });
    return true;
  }
  return false;
}

function copySavedSqlSidebarNodes(savedSqlFileIds: readonly string[]): void {
  store.treeClipboard = { kind: "saved-sql-copy", fileIds: [...savedSqlFileIds] };
  void (async () => {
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
  })();
}

function copySelectedSidebarNames(): boolean {
  const nodes = selectedSidebarNodesInVisibleOrder();
  if (nodes.length === 0) return false;
  const copiedCount = copySelectedConnectionsToClipboards(nodes, (connectionIds) => store.copyConnectionsToTreeClipboard(connectionIds), copyToClipboard);
  if (copiedCount > 0) {
    toast(t("connection.copied"), 2000);
    return true;
  }
  const savedSqlFileIds = savedSqlClipboardFileIds(nodes);
  if (savedSqlFileIds.length > 0) {
    markFileClipboardCopyHandled();
    copySavedSqlSidebarNodes(savedSqlFileIds);
    return true;
  }
  const tableNodes = nodes.filter((node) => node.type === "table" && !!node.connectionId && !!node.database);
  store.treeClipboard =
    tableNodes.length > 0
      ? {
          kind: "table-copy",
          tables: tableNodes.map((node) => ({
            connectionId: node.connectionId!,
            database: node.database!,
            schema: connectionObjectTreeNodeSchema(store.getConfig(node.connectionId!), node.database!, node.schema),
            tableName: node.label,
            tableComment: node.comment,
          })),
        }
      : null;
  const activeNodeId = store.selectedTreeNodeId;
  const activeNode = activeNodeId ? (flatTreeIndex.value.nodeById.get(activeNodeId) ?? nodes[0]!) : nodes[0]!;
  const config = activeNode.connectionId ? store.getConfig(activeNode.connectionId) : undefined;
  const copyText = formatSidebarTableCopyText(activeNode, nodes, {
    separator: settingsStore.editorSettings.sidebarCopyTableNameSeparator,
    includeSchema: settingsStore.editorSettings.sidebarCopyTableNameIncludeSchema,
    databaseType: activeNode.connectionId ? effectiveDatabaseTypeForConnection(config) : undefined,
    driverProfile: config?.driver_profile,
    identifierQuote: activeNode.connectionId ? store.connectionIdentifierQuote?.(activeNode.connectionId) : undefined,
  });
  copyToClipboard(copyText)
    .then(() => toast(t("connection.copied"), 2000))
    .catch((e: any) => toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000));
  return true;
}

function requestSelectedSidebarPaste(): boolean {
  const clipboard = store.treeClipboard;
  const selectedNodeId = store.selectedTreeNodeId;
  if (clipboard?.kind === "connection-copy") {
    const selectedNode = selectedNodeId ? flatTreeIndex.value.nodeById.get(selectedNodeId) : null;
    const targetGroupId = connectionPasteTargetGroupId(selectedNode, (connectionId) => store.groupIdForConnection(connectionId));
    void store
      .pasteConnectionClipboard(targetGroupId)
      .then((count) => {
        if (count > 0) toast(count > 1 ? t("connection.duplicatedSelected", { count }) : t("connection.duplicated"), 2000);
      })
      .catch((e: any) => toast(t("connection.saveFailed", { message: e?.message || String(e) }), 5000));
    return true;
  }
  if (!selectedNodeId) return false;
  if (clipboard?.kind === "saved-sql-copy" && clipboard.fileIds.length > 0) {
    return pasteHandlerRegistry.request(selectedNodeId);
  }
  if (clipboard?.kind !== "table-copy" || clipboard.tables.length === 0) return false;

  return pasteHandlerRegistry.request(selectedNodeId);
}

function onWindowCopy(event: ClipboardEvent) {
  if (event.defaultPrevented || window.getSelection()?.toString()) return;
  const active = document.activeElement;
  if (!sidebarShortcutTargetIsActive(active) || !sidebarShortcutTargetAllowsAppShortcut(active)) return;
  const nodes = selectedSidebarNodesInVisibleOrder();
  const savedSqlFileIds = savedSqlClipboardFileIds(nodes);
  if (savedSqlFileIds.length === 0) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  if (isRecentFileClipboardCopy()) return;
  markFileClipboardCopyHandled();
  copySavedSqlSidebarNodes(savedSqlFileIds);
}

function onWindowPaste(event: ClipboardEvent) {
  if (event.defaultPrevented) return;
  const active = document.activeElement;
  if (!sidebarShortcutTargetIsActive(active) || !sidebarShortcutTargetAllowsAppShortcut(active)) return;
  if (store.treeClipboard?.kind !== "saved-sql-copy" || store.treeClipboard.fileIds.length === 0) return;
  if (!requestSelectedSidebarPaste()) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
}

onMounted(() => {
  refreshSidebarDatabaseAliases();
  window.addEventListener("storage", refreshSidebarDatabaseAliases);
  sidebarLayoutMonitor.start();
  window.addEventListener("keydown", onWindowKeydown);
  window.addEventListener("copy", onWindowCopy, true);
  window.addEventListener("paste", onWindowPaste, true);
});

onUnmounted(() => {
  store.sidebarSearchQuery = "";
  store.clearSidebarSearchDetailTables();
  window.removeEventListener("storage", refreshSidebarDatabaseAliases);
  sidebarLayoutMonitor.dispose();
  sidebarTreeRuntime.dispose();
  sidebarActionGeneration += 1;
  clearSidebarContextMenu();
  sidebarDdlTarget.value = null;
  sidebarDatabaseDdlTarget.value = null;
  createIndexConnectionId.value = null;
  sidebarElasticsearchIndexMetadataTarget.value = null;
  sidebarObjectSourceTarget.value = null;
  sundbSequence.value = undefined;
  sidebarPostgresSequenceTarget.value = null;
  sidebarProcedureTarget.value = null;
  sidebarVisibleDatabasesTarget.value = null;
  sidebarVisibleSchemasTarget.value = null;
  sidebarVisibleNacosNamespacesTarget.value = null;
  sidebarTreeItemDialogController.value = null;
  resetSidebarTreeDialogState();
  window.removeEventListener("keydown", onWindowKeydown);
  window.removeEventListener("copy", onWindowCopy, true);
  window.removeEventListener("paste", onWindowPaste, true);
  cancelPendingSidebarDataOpen();
  remoteTableSearchDebouncer.cancelAll();
  localTableSearchDebouncer.cancelAll();
  localTableSearchRequestRevisions.clear();
  pendingInvalidatedTableSearchScopes.clear();
  tableSearchFocusRestoreTokens.clear();
  latestTableSearchInteractionParentId = null;
  latestTableSearchInteractionId = 0;
  stopSidebarScrollbarDrag();
  stopSidebarHorizontalScrollbarDrag();
  sidebarScrollbarResizeObserver?.disconnect();
  window.cancelAnimationFrame(sidebarScrollbarAnimationFrame);
  window.clearTimeout(sidebarScrollingTimer);
  if (sidebarCommentMeasureFrame) window.cancelAnimationFrame(sidebarCommentMeasureFrame);
  if (sidebarTreeContentMeasureFrame) window.cancelAnimationFrame(sidebarTreeContentMeasureFrame);
  rendererSwitchScrollRestoreToken += 1;
  rendererSwitchScrollRestoreInFlight = false;
  pendingRendererSwitchScrollSnapshot = null;
});

defineExpose({
  focusSearch,
  createNewGroup,
  collapseAllTreeNodes,
  locateTabInSidebar,
  disconnectAllActiveConnections,
  focusSelectedNode,
  openTableStructureForSelection: openSidebarTableStructureForSelection,
  refreshSidebar: requestSelectedSidebarRefresh,
});
</script>

<template>
  <div ref="rootRef" class="@container/sidebar h-full min-h-0 flex flex-col select-none" :style="sidebarRootStyle" @pointerenter="pointerInsideTree = true" @pointerleave="pointerInsideTree = false">
    <SidebarTreeRuntimeHost
      :ref="bindSidebarTreeRuntimeHost"
      :node="sidebarTreeRuntimeInitialNode"
      :depth="0"
      @search-toggle="onSearchToggle"
      @node-toggled="handleTreeNodeToggled"
      @open-ddl="openSidebarDdl"
      @open-database-ddl="openSidebarDatabaseDdl"
      @peek-structure="openSidebarStructurePeek"
      @create-elasticsearch-index="openElasticsearchCreateIndex"
      @open-elasticsearch-index-metadata="openSidebarElasticsearchIndexMetadata"
      @open-object-source="openSidebarObjectSource"
      @open-sundb-sequence="openSundbSequence"
      @open-postgres-sequence="openSidebarPostgresSequence"
      @open-procedure="openSidebarProcedure"
      @open-settings="openSidebarSettings"
      @open-connection-settings="(connectionId) => emit('open-connection-settings', connectionId)"
      @open-data="openSidebarData"
      @open-visible-databases="openSidebarVisibleDatabases"
      @open-visible-schemas="openSidebarVisibleSchemas"
      @open-visible-nacos-namespaces="openSidebarVisibleNacosNamespaces"
      @open-table-name-filters="openSidebarTableNameFilters"
      @add-to-ai="(nodes) => emit('add-to-ai', nodes)"
      @request-connection-rename="startRenamingConnectionNode"
      @request-group-rename="startRenamingCreatedGroup"
      @request-saved-sql-rename="startRenamingSavedSqlNode"
      @open-danger-dialog="openSidebarDangerDialog"
      @open-dialog-controller="updateSidebarTreeItemDialogController"
      @open-install-extension="openSidebarInstallExtension"
      @open-extension-details="openSidebarExtensionDetails"
      @open-event-trigger-details="openSidebarEventTriggerDetails"
      @open-server-trigger-details="openSidebarServerTrigger"
      @toggle-server-trigger="toggleSidebarServerTrigger"
      @drop-server-trigger="openSidebarServerTriggerDrop"
      @create-linked-server="openSidebarLinkedServer($event)"
      @open-linked-server-properties="openSidebarLinkedServer($event, $event.linkedServer)"
      @test-linked-server="testSidebarLinkedServer"
      @drop-linked-server="openSidebarLinkedServerDrop"
    />
    <div class="connection-tree-search sticky top-0 z-10 bg-background px-2 py-1">
      <div class="relative flex items-center gap-1">
        <div class="@container relative min-w-0 flex-1">
          <Loader2 v-if="isSidebarSearchLoading" class="absolute left-2 top-1/2 -translate-y-1/2 h-3 w-3 animate-spin text-muted-foreground" />
          <button
            v-else
            type="button"
            class="absolute left-0.5 top-1/2 hidden h-5 w-5 @min-[144px]:flex -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent"
            :title="t('common.quickLocateByName') + ' (' + quickLocate.title + ')'"
            :aria-label="t('common.quickLocateByName')"
            :aria-pressed="quickLocateActive"
            @mousedown.prevent
            @click="toggleQuickLocate"
          >
            <ScanSearch v-if="quickLocateActive" class="h-3 w-3 text-primary" />
            <Search v-else class="h-3 w-3" />
          </button>
          <ObjectSearchHistory ref="searchHistory" :disabled="quickLocateActive" :scope="regexMode ? 'sidebar-regex' : 'sidebar'" @select="selectSearchHistory" v-slot="{ inputProps }">
            <input
              ref="searchInputRef"
              v-bind="inputProps"
              v-model="visibleSearchInput"
              autocapitalize="off"
              autocorrect="off"
              spellcheck="false"
              class="w-full h-6 text-xs rounded border bg-background focus:outline-none focus:ring-1 focus:ring-ring dark:selection:bg-foreground dark:selection:text-background"
              :class="[
                isSidebarSearchLoading ? 'pl-6' : 'pl-2 @min-[144px]:pl-6',
                quickLocateActive ? 'pr-14 @min-[144px]:pr-[4.75rem]' : searchQuery ? 'pr-11 @min-[280px]/sidebar:pr-20' : 'pr-6 @min-[280px]/sidebar:pr-14',
                !quickLocateActive && regexMode && compileSearchRegex(searchQuery).invalid ? 'border-destructive focus:ring-destructive' : 'border-border',
              ]"
              :aria-invalid="!quickLocateActive && regexMode && compileSearchRegex(searchQuery).invalid ? 'true' : 'false'"
              :aria-label="quickLocateActive ? t('common.quickLocatePlaceholder') : t('grid.search')"
              @blur="quickLocate.stop"
              :placeholder="quickLocateActive ? t('common.quickLocatePlaceholder') : activeSearchDatabase ? t('sidebar.searchInSelectedDatabase', { name: activeSearchDatabase.label }) : t('grid.search')"
              @change="recordSearch"
              @keydown="onSearchKeydown"
            />
          </ObjectSearchHistory>
          <span v-if="quickLocateActive" role="status" class="pointer-events-none absolute inset-y-0 right-2 flex items-center text-xs tabular-nums text-muted-foreground">{{ quickLocateStatus }}</span>
          <div v-else class="absolute inset-y-0 right-0.5 flex items-center">
            <button v-if="searchQuery" type="button" class="flex h-5 w-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground" :aria-label="t('common.clear')" @mousedown.prevent @click="searchQuery = ''">
              <X class="h-3 w-3" />
            </button>
            <LightTooltip :text="t('sidebar.regexSearchTooltip')" side="top" :delay="300">
              <SidebarRegexToggleButton :label="t('sidebar.regexSearch')" :pressed="regexMode" :invalid="regexMode && compileSearchRegex(searchQuery).invalid" @toggle="regexMode = !regexMode" />
            </LightTooltip>
            <div class="hidden @min-[280px]/sidebar:flex">
              <LightTooltip :text="t('sidebar.globalLocalSearchTooltip')" side="top" :delay="300">
                <Switch size="sm" :model-value="settingsStore.editorSettings.sidebarGlobalSearchLocal" :disabled="regexMode || searchOnlyExpandedBranches" :aria-label="t('sidebar.globalLocalSearch')" @update:model-value="selectSidebarListOption('local-search')" />
              </LightTooltip>
            </div>
          </div>
        </div>
        <LightTooltip :text="t('sidebar.locateActiveTab')" side="top" :delay="300" nowrap>
          <SidebarLocateButton :label="t('sidebar.locateActiveTab')" @locate="locateActiveTabInSidebar" />
        </LightTooltip>
        <LightTooltip :text="sidebarListOptionsLabel" side="top" :delay="300" nowrap>
          <span class="inline-flex">
            <LightDropdown
              model-value=""
              :items="sidebarListOptionItems"
              :selected-values="keepInactiveVisible && !activeSearchDatabase ? [...selectedSidebarListOptions, 'keep-inactive'] : selectedSidebarListOptions"
              :aria-label="sidebarListOptionsLabel"
              :trigger-class="['shrink-0 h-6 w-6 flex items-center justify-center rounded border border-border hover:bg-accent', hasCustomSidebarListOptions || keepInactiveVisible ? 'text-primary bg-primary/10 border-primary/30' : 'text-muted-foreground'].join(' ')"
              item-icon-class="h-3.5 w-3.5"
              content-class="w-max min-w-0"
              max-height="calc(100vh - 16px)"
              selected-item-class="bg-primary/10 text-primary"
              selected-check-class="text-primary"
              :show-trigger-label="false"
              :show-chevron="false"
              :close-on-select="false"
              align="end"
              @update:model-value="selectSidebarListOption"
            >
              <template #trigger-icon="{ open }">
                <SidebarListOptionsIcon :filtered="hasSearchScopeFilter" :open="open" />
              </template>
            </LightDropdown>
          </span>
        </LightTooltip>
        <ActiveConnectionFilterButton :active-connection-count="store.connectedIds.size" :pressed="showConnectedConnectionsOnly" @toggle="showConnectedConnectionsOnly = !showConnectedConnectionsOnly" />
      </div>
    </div>
    <section v-if="settingsStore.editorSettings.sidebarShowPinnedObjects !== false && pinnedSidebarItems.length && !isTreeSearchFiltering" class="shrink-0 border-b border-border">
      <button type="button" class="flex w-full items-center gap-1.5 px-2 py-1 font-medium text-muted-foreground hover:bg-accent hover:text-accent-foreground" :aria-expanded="pinnedObjectsOpen" @click="pinnedObjectsOpen = !pinnedObjectsOpen">
        <ChevronRight class="size-3.5 shrink-0 transition-transform" :class="{ 'rotate-90': pinnedObjectsOpen }" aria-hidden="true" />
        <Pin class="size-3.5 shrink-0" aria-hidden="true" />
        {{ t("sidebar.pinnedObjects") }}
      </button>
      <ul v-if="pinnedObjectsOpen" data-testid="pinned-sidebar-objects" class="max-h-40 overflow-y-auto px-1 pb-1">
        <li v-for="{ key, entry, context } in pinnedSidebarItems" :key="key" class="flex min-w-0 items-center gap-1">
          <button
            type="button"
            :title="context ? `${entry.name} · ${context}` : entry.name"
            :disabled="openingPinnedObjectKey === key"
            :aria-busy="openingPinnedObjectKey === key"
            class="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm px-2 py-1 text-left hover:bg-accent hover:text-accent-foreground"
            @click="openPinnedSidebarObject(key, entry)"
          >
            <Loader2 v-if="openingPinnedObjectKey === key" class="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
            <component :is="entry.type === 'database' ? Database : Table2" v-else class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate">{{ entry.name }}</span>
            <span class="max-w-[50%] truncate text-muted-foreground">{{ context }}</span>
          </button>
          <button type="button" :title="t('contextMenu.unpin')" :aria-label="t('contextMenu.unpin')" class="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground" @click="store.unpinSidebarObject(key)">
            <PinOff class="size-3.5" aria-hidden="true" />
          </button>
        </li>
      </ul>
    </section>
    <CustomContextMenu ref="sidebarContextMenuRef" :items="sidebarContextMenuItems" v-slot="contextMenuSlot" @close="clearSidebarContextMenu">
      <div v-if="flatNodes.length > 0 && useVirtualTree" ref="treeScrollShellRef" class="connection-tree-scroll-shell relative min-h-0 flex-1" :class="{ 'connection-tree-scroll-shell--horizontal-overflow': hasSidebarHorizontalOverflow }">
        <!-- NOTE: flow-mode is intentionally NOT used here. vue-virtual-scroller
             v3.0.4's flow-mode view-pool bookkeeping produces an internally
             inconsistent DOM in this app (window/spacers updated but pool views
             never materialized -> blank band). Tree rows are fixed 28px (labels
             truncate), so the standard absolute-positioning mode is safe and
             keeps the materialized window in sync with the viewport. -->
        <RecycleScroller
          ref="treeScrollerRef"
          class="sidebar-tree connection-tree-scroller h-full overflow-y-auto"
          :class="sidebarTreeOverflowClass"
          :style="sidebarTreeScrollerStyle"
          @click="clearSidebarSelection"
          @wheel="onTreeWheel"
          :items="flatNodes"
          :item-size="flatNodes[0]?.size === undefined ? sidebarTreeRowHeight : null"
          :min-item-size="sidebarTreeRowHeight"
          :buffer="SIDEBAR_TREE_SCROLL_BUFFER"
          :prerender="SIDEBAR_TREE_PRERENDER_COUNT"
          :skip-hover="true"
          key-field="renderKey"
          type-field="poolType"
          list-class="connection-tree-content"
        >
          <template #default="{ item }">
            <TreeItem
              :node="item.node"
              :depth="item.depth"
              :reorder-disabled="isRootListPartial"
              :move-to-group-only="isConnectionListAlphabeticallySorted"
              :pending-rename="pendingRenameNodeId === item.node.id"
              :highlighted="highlightedNodeId === item.node.id"
              :comment-label-width="sidebarCommentLabelWidths.get(item.node.id)"
              :row-size="item.size"
              @context-menu="(event, node) => openSidebarContextMenu(event, node, contextMenuSlot.onContextMenu)"
              @rename-started="pendingRenameNodeId = null"
              @group-created="startRenamingCreatedGroup"
            />
          </template>
        </RecycleScroller>
        <div v-if="stickyConnection" class="sticky-connection-header absolute inset-x-0 top-0 z-[7]" :style="stickyConnectionStyle">
          <div ref="stickyConnectionRowRef">
            <TreeItem :key="stickyConnection.renderKey" :node="stickyConnection.node" :depth="stickyConnection.depth" :reorder-disabled="true" :reference-drag-disabled="true" @context-menu="(event, node) => openSidebarContextMenu(event, node, contextMenuSlot.onContextMenu)" />
          </div>
        </div>
        <div v-if="stickyNode" class="pointer-events-none absolute inset-x-0 z-[5] overflow-clip" :style="{ top: `${stickyConnectionHeight}px` }">
          <div class="sticky-database-header pointer-events-auto" :style="stickyContainerStyle">
            <div ref="stickyRowRef">
              <TreeItem
                :node="stickyNode.node"
                :depth="stickyNode.depth"
                :reorder-disabled="true"
                :reference-drag-disabled="true"
                :comment-label-width="sidebarCommentLabelWidths.get(stickyNode.node.id)"
                :is-sticky-context="stickyProductionContext"
                @context-menu="(event, node) => openSidebarContextMenu(event, node, contextMenuSlot.onContextMenu)"
              />
            </div>
            <TreeItem v-if="stickyTableSearchNode" :key="stickyTableSearchNode.renderKey" :node="stickyTableSearchNode.node" :depth="stickyTableSearchNode.depth" :reorder-disabled="true" :reference-drag-disabled="true" />
          </div>
        </div>
        <div v-if="stickyProductionContext" class="sidebar-sticky-production" :style="{ top: `${stickyConnectionHeight}px`, height: `${sidebarTreeRowHeight}px` }">
          <ProductionContextBadge compact />
        </div>
        <div
          v-if="hasSidebarVerticalOverflow"
          ref="sidebarScrollbarTrackRef"
          class="sidebar-tree-scrollbar"
          :class="{ 'sidebar-tree-scrollbar--scrolling': isScrollingSidebar, 'sidebar-tree-scrollbar--dragging': isDraggingSidebarScrollbar, 'sidebar-tree-scrollbar--with-horizontal': hasSidebarHorizontalOverflow }"
          @pointerdown="onSidebarScrollbarTrackPointerDown"
        >
          <div class="sidebar-tree-scrollbar__thumb" :style="sidebarScrollbarThumbStyle" @pointerdown.stop="onSidebarScrollbarThumbPointerDown" />
        </div>
        <div
          v-if="hasSidebarHorizontalOverflow"
          ref="sidebarHorizontalScrollbarTrackRef"
          class="sidebar-tree-horizontal-scrollbar"
          :class="{ 'sidebar-tree-horizontal-scrollbar--with-vertical': hasSidebarVerticalOverflow, 'sidebar-tree-horizontal-scrollbar--dragging': isDraggingSidebarHorizontalScrollbar }"
          @pointerdown="onSidebarHorizontalScrollbarTrackPointerDown"
        >
          <div class="sidebar-tree-horizontal-scrollbar__thumb" :style="sidebarHorizontalScrollbarThumbStyle" @pointerdown.stop="onSidebarHorizontalScrollbarThumbPointerDown" />
        </div>
      </div>
      <div v-else-if="flatNodes.length > 0" ref="treeScrollShellRef" class="connection-tree-scroll-shell relative min-h-0 flex-1" :class="{ 'connection-tree-scroll-shell--horizontal-overflow': hasSidebarHorizontalOverflow }">
        <div ref="plainTreeScrollerRef" class="sidebar-tree connection-tree-scroller h-full overflow-y-auto" :class="sidebarTreeOverflowClass" :style="sidebarTreeScrollerStyle" @click="clearSidebarSelection" @wheel="onTreeWheel" @scroll.passive="onTreeScroll">
          <div class="connection-tree-content">
            <TreeItem
              v-for="item in flatNodes"
              :key="item.renderKey"
              :node="item.node"
              :depth="item.depth"
              :reorder-disabled="isRootListPartial"
              :move-to-group-only="isConnectionListAlphabeticallySorted"
              :pending-rename="pendingRenameNodeId === item.node.id"
              :highlighted="highlightedNodeId === item.id"
              :comment-label-width="sidebarCommentLabelWidths.get(item.node.id)"
              :row-size="item.size"
              @context-menu="(event, node) => openSidebarContextMenu(event, node, contextMenuSlot.onContextMenu)"
              @rename-started="pendingRenameNodeId = null"
              @group-created="startRenamingCreatedGroup"
            />
          </div>
        </div>
        <div v-if="stickyConnection" class="sticky-connection-header absolute inset-x-0 top-0 z-[7]" :style="stickyConnectionStyle">
          <div ref="stickyConnectionRowRef">
            <TreeItem :key="stickyConnection.renderKey" :node="stickyConnection.node" :depth="stickyConnection.depth" :reorder-disabled="true" :reference-drag-disabled="true" @context-menu="(event, node) => openSidebarContextMenu(event, node, contextMenuSlot.onContextMenu)" />
          </div>
        </div>
        <div v-if="stickyNode" class="pointer-events-none absolute inset-x-0 z-[5] overflow-clip" :style="{ top: `${stickyConnectionHeight}px` }">
          <div class="sticky-database-header pointer-events-auto" :style="stickyContainerStyle">
            <div ref="stickyRowRef">
              <TreeItem
                :node="stickyNode.node"
                :depth="stickyNode.depth"
                :reorder-disabled="true"
                :reference-drag-disabled="true"
                :comment-label-width="sidebarCommentLabelWidths.get(stickyNode.node.id)"
                :is-sticky-context="stickyProductionContext"
                @context-menu="(event, node) => openSidebarContextMenu(event, node, contextMenuSlot.onContextMenu)"
              />
            </div>
            <TreeItem v-if="stickyTableSearchNode" :key="stickyTableSearchNode.renderKey" :node="stickyTableSearchNode.node" :depth="stickyTableSearchNode.depth" :reorder-disabled="true" :reference-drag-disabled="true" />
          </div>
        </div>
        <div v-if="stickyProductionContext" class="sidebar-sticky-production" :style="{ top: `${stickyConnectionHeight}px`, height: `${sidebarTreeRowHeight}px` }">
          <ProductionContextBadge compact />
        </div>
        <div
          v-if="hasSidebarVerticalOverflow"
          ref="sidebarScrollbarTrackRef"
          class="sidebar-tree-scrollbar"
          :class="{ 'sidebar-tree-scrollbar--scrolling': isScrollingSidebar, 'sidebar-tree-scrollbar--dragging': isDraggingSidebarScrollbar, 'sidebar-tree-scrollbar--with-horizontal': hasSidebarHorizontalOverflow }"
          @pointerdown="onSidebarScrollbarTrackPointerDown"
        >
          <div class="sidebar-tree-scrollbar__thumb" :style="sidebarScrollbarThumbStyle" @pointerdown.stop="onSidebarScrollbarThumbPointerDown" />
        </div>
        <div
          v-if="hasSidebarHorizontalOverflow"
          ref="sidebarHorizontalScrollbarTrackRef"
          class="sidebar-tree-horizontal-scrollbar"
          :class="{ 'sidebar-tree-horizontal-scrollbar--with-vertical': hasSidebarVerticalOverflow, 'sidebar-tree-horizontal-scrollbar--dragging': isDraggingSidebarHorizontalScrollbar }"
          @pointerdown="onSidebarHorizontalScrollbarTrackPointerDown"
        >
          <div class="sidebar-tree-horizontal-scrollbar__thumb" :style="sidebarHorizontalScrollbarThumbStyle" @pointerdown.stop="onSidebarHorizontalScrollbarThumbPointerDown" />
        </div>
      </div>
    </CustomContextMenu>

    <SidebarMenuPreferencesDialog v-if="sidebarMenuPreferences" v-model:open="sidebarMenuPreferencesOpen" :scope="sidebarMenuPreferences.scope" :items="sidebarMenuPreferences.items" />
    <div v-if="showConnectedConnectionsOnly && store.connectedIds.size > 0" class="shrink-0 border-t border-border bg-background px-2 py-2">
      <Button type="button" variant="outline" size="sm" class="h-7 w-full justify-center gap-1.5 text-xs" :disabled="isDisconnectingAllActiveConnections" @click="disconnectAllActiveConnections">
        <Loader2 v-if="isDisconnectingAllActiveConnections" class="h-3.5 w-3.5 animate-spin" />
        <Unplug v-else class="h-3.5 w-3.5" />
        {{ t("sidebar.disconnectAllActiveConnections") }}
      </Button>
    </div>
    <SidebarDatabaseDdlDialog v-if="sidebarDatabaseDdlTarget" v-model:open="sidebarDatabaseDdlOpen" :connection-id="sidebarDatabaseDdlTarget.connectionId!" :database="sidebarDatabaseDdlTarget.database!" :catalog="sidebarDatabaseDdlTarget.catalog" :schema="sidebarDatabaseDdlTarget.schema" />
    <SidebarDdlViewDialog
      v-if="sidebarDdlTarget"
      v-model:open="sidebarDdlOpen"
      :connection-id="sidebarDdlTarget.connectionId!"
      :database="sidebarDdlTarget.database!"
      :catalog="sidebarDdlTarget.catalog"
      :schema="sidebarDdlTarget.schema"
      :table-name="sidebarDdlTarget.label"
      :object-type="tableDdlObjectTypeForSidebarNode(sidebarDdlTarget.type)"
      :database-type="sidebarDdlDatabaseType"
      :dialect="codeMirrorSqlDialect(sidebarDdlDatabaseType)"
      :format-dialect="sqlFormatDialectForDbType(sidebarDdlDatabaseType)"
    />

    <TableStructurePeekDialog
      v-if="sidebarStructureTarget"
      :table-name="sidebarStructureTarget.objectName || sidebarStructureTarget.label"
      :table-comment="sidebarStructureTarget.comment"
      :schema="sidebarStructureTarget.schema"
      :columns="sidebarStructureColumns"
      :loading="sidebarStructureLoading"
      :error="sidebarStructureError"
      :database-type="sidebarStructureDatabaseType"
      :insert-enabled="false"
      @close="closeSidebarStructurePeek"
    />

    <SidebarElasticsearchCreateIndexDialog v-if="createIndexConnectionId" :connection-name="store.getConfig(createIndexConnectionId)?.name ?? ''" @close="createIndexConnectionId = null" @preview="openCreateIndexRequest" />
    <SidebarElasticsearchIndexMetadataDialog
      v-if="sidebarElasticsearchIndexMetadataTarget"
      v-model:open="sidebarElasticsearchIndexMetadataOpen"
      :connection-id="sidebarElasticsearchIndexMetadataTarget.node.connectionId!"
      :index="sidebarElasticsearchIndexMetadataTarget.node.label"
      :kind="sidebarElasticsearchIndexMetadataTarget.kind"
    />

    <SidebarObjectSourceDialog
      v-if="sidebarObjectSourceTarget && sidebarObjectSourceType"
      v-model:open="sidebarObjectSourceOpen"
      :connection-id="sidebarObjectSourceTarget.node.connectionId!"
      :database="sidebarObjectSourceTarget.node.database!"
      :catalog="sidebarObjectSourceTarget.node.catalog"
      :schema="sidebarObjectSourceResolvedTarget?.schema"
      :name="sidebarObjectSourceResolvedTarget!.name"
      :relation-name="sidebarObjectSourceTarget.node.tableName"
      :signature="sidebarObjectSourceResolvedTarget?.signature"
      :object-type="sidebarObjectSourceType"
      :database-type="sidebarObjectSourceDatabaseType"
      :dialect="sidebarObjectSourceDialect"
      :format-dialect="sidebarObjectSourceFormatDialect"
      :initial-editing="sidebarObjectSourceTarget.initialEditing"
      :initial-section="sidebarObjectSourceTarget.initialSection"
      :focus-member="sidebarObjectSourceFocusMember ?? undefined"
      :create-trigger="sidebarObjectSourceTarget.createTrigger?.payload"
      :execution-schema="sidebarObjectSourceTarget.node.schema || sidebarObjectSourceTarget.node.database"
      :trigger-identity-mode="exactOracleTriggerNodeMetadata(sidebarObjectSourceTarget.node) ? 'exact' : undefined"
      @open-object="(context: ObjectDependencyTarget, target: SqlObjectNavigationTarget) => emit('open-dependency-object', context, target)"
      @saved="refreshSidebarActionTarget"
    />

    <SidebarSundbSequenceDialog
      v-if="sundbSequence?.node.connectionId && sundbSequence.node.database != null && sundbSequence.node.schema && sundbSequence.node.objectName"
      open
      :connection-id="sundbSequence.node.connectionId"
      :database="sundbSequence.node.database"
      :schema="sundbSequence.node.schema"
      :name="sundbSequence.node.objectName"
      :initial-ddl="sundbSequence.ddl"
      @update:open="closeSundbSequence"
      @saved="refreshSundbSequence"
    />
    <SidebarPostgresSequenceDialog
      v-if="sidebarPostgresSequenceTarget?.connectionId && sidebarPostgresSequenceTarget.database && sidebarPostgresSequenceTarget.schema"
      v-model:open="sidebarPostgresSequenceOpen"
      :connection-id="sidebarPostgresSequenceTarget.connectionId"
      :database="sidebarPostgresSequenceTarget.database"
      :schema="sidebarPostgresSequenceTarget.schema"
      :name="sidebarPostgresSequenceTarget.objectName!"
      :on-unsupported-version="sidebarPostgresSequenceFallback ? openSidebarPostgresSequenceSource : undefined"
      @saved="refreshSidebarActionTarget"
    />

    <SidebarProcedureExecutionDialog
      v-if="sidebarProcedureTarget?.connectionId && hasTreeNodeDatabaseContext(sidebarProcedureTarget)"
      v-model:open="sidebarProcedureOpen"
      :connection-id="sidebarProcedureTarget.connectionId"
      :database="sidebarProcedureTarget.database"
      :database-type="effectiveDatabaseTypeForConnection(store.getConfig(sidebarProcedureTarget.connectionId))"
      :schema="sidebarProcedureTarget.schema"
      :routine-name="sidebarProcedureTarget.objectName || sidebarProcedureTarget.label"
      :routine-signature="sidebarProcedureTarget.signature"
      @open-sql="openSidebarProcedureSql"
      @execute="executeSidebarProcedureSql"
    />

    <OracleDatabaseLinksDialog
      v-if="sidebarOracleDatabaseLinksTarget"
      :open="true"
      :connection-id="sidebarOracleDatabaseLinksTarget.connectionId"
      :database="sidebarOracleDatabaseLinksTarget.database"
      :name="sidebarOracleDatabaseLinksTarget.name"
      :owner="sidebarOracleDatabaseLinksTarget.owner"
      @update:open="
        (open) => {
          if (!open) sidebarOracleDatabaseLinksTarget = null;
        }
      "
      @changed="store.refreshOracleDatabaseLinks(sidebarOracleDatabaseLinksTarget.connectionId)"
    />

    <SidebarVisibleDatabasesDialog v-if="sidebarVisibleDatabasesTarget?.connectionId" v-model:open="sidebarVisibleDatabasesOpen" :connection-id="sidebarVisibleDatabasesTarget.connectionId" :connection-name="sidebarVisibleDatabasesTarget.label" />

    <SidebarVisibleSchemasDialog
      v-if="sidebarVisibleSchemasTarget?.connectionId && sidebarVisibleSchemasTarget.database != null"
      v-model:open="sidebarVisibleSchemasOpen"
      :connection-id="sidebarVisibleSchemasTarget.connectionId"
      :connection-name="sidebarVisibleSchemasTarget.label === DEFAULT_DATABASE_TREE_LABEL ? t(DEFAULT_DATABASE_TREE_LABEL) : sidebarVisibleSchemasTarget.label"
      :database="sidebarVisibleSchemasTarget.database"
    />

    <SidebarVisibleNacosNamespacesDialog v-if="sidebarVisibleNacosNamespacesTarget?.connectionId" v-model:open="sidebarVisibleNacosNamespacesOpen" :connection-id="sidebarVisibleNacosNamespacesTarget.connectionId" :connection-name="sidebarVisibleNacosNamespacesTarget.label" />
    <Dialog v-model:open="sidebarTableNameFilterOpen">
      <DialogContent class="max-w-xl">
        <DialogHeader class="space-y-2">
          <DialogTitle>{{ t("contextMenu.tableNameFilters") }}</DialogTitle>
          <DialogDescription>
            {{ t("contextMenu.tableNameFiltersDescription") }}
          </DialogDescription>
        </DialogHeader>
        <div class="space-y-5 py-1">
          <select v-if="tableNameFilterSources.length" class="h-9 w-full rounded-md border bg-background px-3 text-sm" :aria-label="t('contextMenu.tableNameFilterCopyFrom')" @change="copySidebarTableNameFilterDraft">
            <option value="" disabled selected>{{ t("contextMenu.tableNameFilterCopyFrom") }}</option>
            <option v-for="source in tableNameFilterSources" :key="source.key" :value="source.key">{{ source.label }}</option>
          </select>
          <div class="rounded-lg border bg-muted/20 p-3.5">
            <label class="mb-2.5 block text-sm font-medium leading-none">{{ t("contextMenu.tableNameFilterInclude") }}</label>
            <textarea
              v-model="tableNameFilterIncludeDraft"
              class="min-h-32 w-full resize-y rounded-md border bg-background px-3 py-2.5 font-mono text-xs leading-relaxed shadow-sm focus:outline-none focus:ring-2 focus:ring-ring/40"
              :placeholder="t('contextMenu.tableNameFilterIncludePlaceholder')"
            ></textarea>
          </div>
          <div class="rounded-lg border bg-muted/20 p-3.5">
            <label class="mb-2.5 block text-sm font-medium leading-none">{{ t("contextMenu.tableNameFilterExclude") }}</label>
            <textarea
              v-model="tableNameFilterExcludeDraft"
              class="min-h-32 w-full resize-y rounded-md border bg-background px-3 py-2.5 font-mono text-xs leading-relaxed shadow-sm focus:outline-none focus:ring-2 focus:ring-ring/40"
              :placeholder="t('contextMenu.tableNameFilterExcludePlaceholder')"
            ></textarea>
          </div>
          <p class="rounded-md bg-muted/50 px-3 py-2 text-xs leading-relaxed text-muted-foreground">{{ t("contextMenu.tableNameFilterLikeHint") }}</p>
        </div>
        <DialogFooter class="gap-2 sm:justify-between">
          <Button variant="ghost" @click="clearSidebarTableNameFilters">{{ t("common.clear") }}</Button>
          <div class="flex gap-2">
            <Button variant="outline" @click="sidebarTableNameFilterOpen = false">{{ t("dangerDialog.cancel") }}</Button>
            <Button @click="saveSidebarTableNameFilters">{{ t("common.save") }}</Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <SidebarTreeItemDialogs v-if="sidebarTreeItemDialogController" :key="sidebarTreeItemDialogController.node?.id" :controller="sidebarTreeItemDialogController" @closed="sidebarTreeItemDialogController = null" />
    <SidebarTableVGroupDialog @created="focusCreatedTableVGroup" />
    <InstallExtensionDialog v-if="sidebarInstallExtensionTarget" ref="sidebarInstallExtensionDialogRef" :node="sidebarInstallExtensionTarget" @close="refreshSidebarActionTarget" @changed="refreshSidebarActionTarget" />
    <ExtensionDetailsDialog v-if="sidebarExtensionDetailsTarget" ref="sidebarExtensionDetailsDialogRef" :node="sidebarExtensionDetailsTarget" />
    <EventTriggerDetailsDialog v-if="sidebarEventTriggerDetailsTarget" ref="sidebarEventTriggerDetailsDialogRef" :node="sidebarEventTriggerDetailsTarget" />
    <SqlServerServerTriggerDialog v-if="sidebarServerTriggerTarget" v-model:open="sidebarServerTriggerOpen" :node="sidebarServerTriggerTarget" />
    <SqlServerLinkedServerPropertiesDialog
      v-if="sidebarLinkedServerConnectionId && sidebarLinkedServerName"
      v-model:open="sidebarLinkedServerOpen"
      :connection-id="sidebarLinkedServerConnectionId"
      :server="sidebarLinkedServerName"
      @changed="refreshSidebarLinkedServer(sidebarLinkedServerConnectionId, sidebarLinkedServerName)"
    />
    <SqlServerLinkedServerDialog v-else-if="sidebarLinkedServerConnectionId" v-model:open="sidebarLinkedServerOpen" :connection-id="sidebarLinkedServerConnectionId" />
    <SqlServerServerObjectDropDialog v-if="sidebarServerObjectDrop" v-model:open="sidebarServerObjectDropOpen" v-bind="sidebarServerObjectDrop" />
    <div v-if="store.treeNodes.length === 0" class="px-3 py-8 text-center text-muted-foreground text-xs">
      {{ t("sidebar.noConnections") }}
    </div>
    <div v-else-if="deferredSearchQuery && !isSidebarSearchLoading && filteredNodes.length === 0 && !(regexMode && compileSearchRegex(deferredSearchQuery).invalid)" class="px-3 py-5 text-center text-xs text-muted-foreground">
      <p role="status">{{ t("grid.noSearchResults") }}</p>
      <Button
        v-if="!searchOnlyExpandedBranches && !regexMode && !settingsStore.editorSettings.sidebarGlobalSearchLocal && settingsStore.editorSettings.sidebarSearchOpenedDatabasesOnly && store.connectedIds.size > 0"
        variant="ghost"
        size="sm"
        class="mt-1 h-auto max-w-full whitespace-normal text-primary"
        :title="t('settings.sidebarSearchOpenedDatabasesOnlyDescription')"
        @click="settingsStore.updateEditorSettings({ sidebarSearchOpenedDatabasesOnly: false })"
      >
        {{ t("sidebar.searchAllDatabases") }}
      </Button>
    </div>
  </div>
</template>

<style scoped>
.sidebar-sticky-production {
  pointer-events: none;
  position: absolute;
  right: 8px;
  z-index: 6;
  display: flex;
  align-items: center;
}

.sticky-database-header,
.sticky-connection-header {
  background-color: var(--sidebar);
  container-type: inline-size;
  overflow: clip;
}

.connection-tree-scroller {
  will-change: scroll-position;
  contain: content;
  scrollbar-width: none;
  -ms-overflow-style: none;
  overflow-anchor: none;
  /* Lets TreeItem's full-bleed row/search-box backgrounds (see
     tree-item-connection-tint / tree-table-search-control in TreeItem.vue)
     size themselves off this scroller's own width via cqw instead of a
     fixed -9999px offset, so they can't inflate this element's own
     scrollWidth when sidebarAllowHorizontalScroll turns on overflow-x. */
  container-type: inline-size;
  container-name: sidebar-tree;
}

.connection-tree-scroller::-webkit-scrollbar {
  width: 0;
  height: 0;
}

.connection-tree-scroller :deep(.vue-recycle-scroller__item-view) {
  min-width: 100%;
  contain: style;
  /* The virtual renderer positions rows at fixed item-size offsets (see
     getSidebarTreeRowHeight). TreeItem rows only guarantee min-h, so rename
     inputs or larger sidebar fonts could grow a row beyond the row height and
     overlap the next row. Pin every materialized row to the fixed height and clip
     any overflow instead of letting the layout drift. */
  height: var(--sidebar-tree-row-height, 28px);
  overflow: clip;
}

.connection-tree-scroller :deep(.vue-recycle-scroller__item-view:has([data-sidebar-comment-below])) {
  height: auto;
}

.connection-tree-scroller.sidebar-tree-horizontal-scroll :deep(.vue-recycle-scroller__item-view) {
  width: max-content;
  /* Viewport-sized controls move within this row when scrolling horizontally.
     Keep the clipping wrapper as wide as the content so it cannot cut them
     off, and let ordinary row backgrounds cover the full scrollable width. */
  min-width: max(100%, var(--sidebar-tree-content-width));
}

.connection-tree-scroller.sidebar-tree-horizontal-scroll :deep(.connection-tree-content),
.connection-tree-scroller.sidebar-tree-horizontal-scroll > .connection-tree-content {
  min-width: max(100%, var(--sidebar-tree-content-width));
}

.connection-tree-scroller.sidebar-tree-horizontal-scroll :deep(.tree-table-search-control),
.connection-tree-scroller.sidebar-tree-horizontal-scroll :deep(.tree-row-viewport) {
  /* These rows may scroll with the tree, but their connection tint must span
     the entire horizontal content range so no white strip appears at the
     right edge after scrolling. */
  width: max(100%, var(--sidebar-tree-content-width));
}

.connection-tree-scroller.sidebar-tree-horizontal-scroll :deep(.tree-table-search-control__content) {
  width: 100cqw;
  min-width: 100cqw;
}

.connection-tree-scroll-shell--horizontal-overflow .connection-tree-scroller {
  height: calc(100% - 10px);
}

.sidebar-tree-scrollbar {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 10;
  width: 12px;
  cursor: default;
  opacity: 0;
  transition: opacity 120ms ease;
}

.sidebar-tree-scrollbar--with-horizontal {
  bottom: 10px;
}

.sidebar-tree-scrollbar--scrolling,
.sidebar-tree-scrollbar:hover,
.sidebar-tree-scrollbar--dragging {
  opacity: 1;
}

.sidebar-tree-scrollbar__thumb {
  position: absolute;
  right: 2px;
  width: 6px;
  min-height: 24px;
  border-radius: 999px;
  background: color-mix(in oklch, var(--foreground) 30%, transparent);
  transition:
    background-color 120ms ease,
    width 120ms ease,
    right 120ms ease;
}

.sidebar-tree-scrollbar:hover .sidebar-tree-scrollbar__thumb,
.sidebar-tree-scrollbar--dragging .sidebar-tree-scrollbar__thumb {
  right: 1px;
  width: 8px;
  background: color-mix(in oklch, var(--foreground) 48%, transparent);
}

html.dbx-legacy-webview .sidebar-tree-scrollbar {
  opacity: 0.9;
}

html.dbx-legacy-webview .sidebar-tree-scrollbar__thumb {
  background: rgba(82, 82, 82, 0.42);
}

html.dbx-legacy-webview.dark .sidebar-tree-scrollbar__thumb {
  background: rgba(212, 212, 216, 0.42);
}

html.dbx-legacy-webview .sidebar-tree-scrollbar:hover .sidebar-tree-scrollbar__thumb,
html.dbx-legacy-webview .sidebar-tree-scrollbar--dragging .sidebar-tree-scrollbar__thumb {
  background: rgba(82, 82, 82, 0.62);
}

html.dbx-legacy-webview.dark .sidebar-tree-scrollbar:hover .sidebar-tree-scrollbar__thumb,
html.dbx-legacy-webview.dark .sidebar-tree-scrollbar--dragging .sidebar-tree-scrollbar__thumb {
  background: rgba(212, 212, 216, 0.62);
}

.sidebar-tree-horizontal-scrollbar {
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  z-index: 10;
  height: 10px;
  cursor: default;
  background: color-mix(in oklch, var(--muted) 45%, transparent);
}

.sidebar-tree-horizontal-scrollbar--with-vertical {
  right: 10px;
}

.sidebar-tree-horizontal-scrollbar__thumb {
  position: absolute;
  bottom: 2px;
  left: 0;
  height: 6px;
  min-width: 24px;
  border-radius: 999px;
  background: color-mix(in oklch, var(--foreground) 34%, transparent);
  transition:
    background-color 120ms ease,
    height 120ms ease,
    bottom 120ms ease;
}

.sidebar-tree-horizontal-scrollbar:hover .sidebar-tree-horizontal-scrollbar__thumb,
.sidebar-tree-horizontal-scrollbar--dragging .sidebar-tree-horizontal-scrollbar__thumb {
  bottom: 1px;
  height: 8px;
  background: color-mix(in oklch, var(--foreground) 50%, transparent);
}
</style>
