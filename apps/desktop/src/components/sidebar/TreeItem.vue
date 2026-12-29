<script setup lang="ts">
import { sidebarNavigationSettings } from "@/lib/sidebar/sidebarNavigationPreferences";
import { oracleScopedDirectoryText } from "@/lib/sidebar/oracleScopedNavigation";
import { objectIcons } from "@/components/icons/objectIcons";
import { ref, computed, inject, nextTick, shallowRef, watch, onBeforeUnmount } from "vue";
import { useI18n } from "vue-i18n";
import {
  Database,
  Table,
  Columns3,
  Eye,
  ChevronRight,
  ChevronDown,
  Loader2,
  FolderOpen,
  FolderClosed,
  TableProperties,
  Hash,
  Key,
  Link,
  Link2,
  Zap,
  Clock,
  ListTree,
  FileCode,
  Network,
  Server,
  Pin,
  Search,
  Plus,
  Braces,
  Package,
  Check,
  UsersRound,
  CalendarClock,
  Gauge,
  ShieldCheck,
  Archive,
  Square,
  Minus,
  X,
  CircleX,
  Ban,
  RefreshCw,
  Ellipsis,
} from "@lucide/vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { mysqlDataCharsetEnabled } from "@/lib/connection/mysqlDataCharset";
import { QUERY_TAB_GROUP_SELECT_EVENT, useQueryStore } from "@/stores/queryStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useToast } from "@/composables/useToast";
import ConnectionBadgeIcon from "@/components/icons/ConnectionBadgeIcon.vue";
import ConnectionIcon from "@/components/icons/ConnectionIcon.vue";
import { sidebarTreeIconSize } from "@/lib/sidebar/connectionBadge";
import ConnectionErrorIndicator from "@/components/connection/ConnectionErrorIndicator.vue";
import ConnectionDetailContent from "@/components/connection/ConnectionDetailContent.vue";
import ReadOnlySessionControl from "@/components/connection/ReadOnlySessionControl.vue";
import ProductionContextBadge from "@/components/common/ProductionContextBadge.vue";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import type { ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import LightTooltip from "@/components/ui/LightTooltip.vue";
import type { ColumnInfo, DatabaseType, TreeNode, TriggerInfo } from "@/types/database";
import {
  alignedCommentLeadingWidth,
  canSidebarTreeNodeShowExpander,
  canTreeNodePin,
  isSidebarCommentSupportedType,
  sidebarTreeNodeComment,
  trailingCommentAvailableWidth,
  trailingCommentGapPx,
  sidebarRightCommentMaxWidthPx,
  treeItemPaddingLeft,
  treeLabelWidthClass,
  usesFullWidthTreeLabel,
} from "@/lib/sidebar/sidebarTreeItemLayout";
import {
  clearActiveTableReferencePayload,
  createColumnReferencePayload,
  createMultiTableReferencePayload,
  createTableReferenceDragEndEvent,
  createTableReferenceDropEvent,
  createTableReferenceHoverEvent,
  isDraggableSchemaName,
  createTableReferencePayload,
  setActiveTableReferencePayload,
  type QueryEditorTableReferencePayload,
} from "@/lib/editor/queryEditorTableDrop";
import { AI_ASSISTANT_TABLE_DROP_ROOT_SELECTOR } from "@/lib/ai/aiTableReferenceDrop";
import { beginTableReferenceDragFeedback, isOverSqlEditorTarget, type TableReferenceDragFeedback } from "@/lib/editor/tableReferenceDragFeedback";
import { formatSidebarObjectStorage } from "@/lib/sidebar/sidebarDatabaseStorage";
import { dataTabOpenModeFromTreeClick } from "@/lib/sidebar/dataTabOpenPolicy";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { isDatabaseVGroupMember, isTableVGroupGroupableRowType, selectedTableVGroupMoveTargets, tableVGroupIdFromNodeId } from "@/lib/table/tableVGroup";
import { findTreeNodeById } from "@/lib/sql/newQueryContext";
import { resolveDatabaseVGroupDropTarget, resolveTableVGroupDropTarget, setTableVGroupDropTargetNodeId, tableVGroupDropTargetNodeId, tableVGroupDropTargetPosition } from "@/lib/sidebar/sidebarTableVGroupDrag";
import { connectionEndpointUserLabel } from "@/lib/connection/connectionPresentation";
import { isCancelSearchShortcut, isExecuteSqlShortcut, isFocusSearchShortcut } from "@/lib/editor/keyboardShortcuts";
import { handleTextInputCaseShortcut } from "@/lib/editor/textInputCaseShortcut";
import { connectionDetailRows, type ConnectionDetailRow } from "@/lib/connection/connectionDetailRows";
import { hexToRgba } from "@/lib/common/color";
import { sidebarDisplayTableName, sidebarHiddenTablePrefixLength } from "@/lib/sidebar/sidebarTableNameDisplay";
import { buildHighlightSegments, matchJoinedAliasHighlightRanges, projectHiddenPrefixHighlightRanges, type SidebarNodeHighlightMatcher, type SidebarSearchHighlightSegment } from "@/lib/sidebar/sidebarSearchHighlight";
import { shouldMeasureSidebarLabelOverflow } from "@/lib/sidebar/sidebarLabelTooltip";
import { SIDEBAR_HOVER_TOOLTIP_DEFAULT_DELAY_MS, resolveHoverTooltipDelayMs } from "@/lib/sidebar/sidebarHoverSettings";
import { filterSidebarModifierSelectionIds, selectedTreeNodesInVisibleOrder as orderSelectedTreeNodes, supportsSidebarModifierSelection, treeSelectionRangeIdsByIndex, treeSelectionRangeIds } from "@/lib/sidebar/sidebarTreeSelection";
import { resolveSidebarColumnDragNames, resolveSidebarTableCopyTargets, type SidebarTableCopyTarget } from "@/lib/sidebar/sidebarTableNameCopy";
import { applyConnectionMultiSelection, applyTreeNodeSelection, connectionMultiSelectionAfterToggle } from "@/lib/sidebar/sidebarConnectionMultiSelect";
import { connectionBearingGroupIdsUnder, connectionIdsUnderGroup } from "@/lib/sidebar/sidebarLayout";
import { connectionGroupConnectionCounts, sidebarGroupConnectionCountLabel } from "@/lib/sidebar/connectionGroupCounts";
import { isSidebarDatabaseOpenForVisual } from "@/lib/sidebar/sidebarDatabaseOpenState";
import { isUnavailableSqlServerDatabase, sqlServerDatabaseStatusText } from "@/lib/sidebar/sqlServerDatabaseStatus";
import { isLoginUserSchemaNode } from "@/lib/sidebar/loginUserNode";
import { sidebarTreeContextKey } from "@/lib/sidebar/sidebarTreeContext";
import { postgresScopeRenameTargets } from "@/lib/sidebar/postgresSchemaRenameTarget";
import { sidebarScopeAliasTargets, sidebarScopeOptionLabel } from "@/lib/sidebar/sidebarDatabaseAlias";
import { columnIndexColorClass } from "@/lib/dataGrid/dataGridColumnIndexIcon";
import { connectionCanConfigureSidebarVisibleDatabases } from "@/lib/sidebar/sidebarVisibleFilterMenu";
import { supportsSidebarObjectNameFilter } from "@/lib/sidebar/sidebarObjectNameFilter";
import { hasTreeNodeDatabaseContext } from "@/lib/sidebar/treeNodeContext";
import { isWindows } from "@/lib/backend/platform";
import { flattenTree } from "@/composables/useFlatTree";
import { isSidebarProductionContainer, showSidebarRowProductionBadge } from "@/lib/sidebar/sidebarProductionBadge";
import { focusSidebarRenameInput } from "@/lib/sidebar/sidebarRenameFocus";
import { ensureSqlExtension, stripSqlExtension } from "@/lib/savedSql/savedSqlFileName";
import { savedSqlErrorMessage } from "@/lib/savedSql/savedSqlErrors";
import { useSavedSqlStore } from "@/stores/savedSqlStore";
import { elasticsearchIndexAliasLabel } from "@/lib/sidebar/elasticsearchIndexActions";
import { isXuguPublicSynonymTreeNode, isXuguSchedulerJobTreeNode } from "@/lib/sidebar/xuguPublicSynonyms";
import { xuguDatafileDetailRows, xuguTablespaceDetailRows } from "@/lib/sidebar/xuguTablespaces";
// --- Drag and Drop ---
import { useDragSort } from "@/composables/useDragSort";
import { hasDragBlockingModifier, hasExceededTreeNodeDragThreshold, isInteractiveDragExclusionTarget, isPrimaryDragButtonHeld, isPrimaryDragStartEvent } from "@/lib/ui/treeNodeDragGuard";
import { sidebarTreeRuntimeKey } from "@/lib/sidebar/sidebarTreeRuntime";
import { treeNodePinKey } from "@/lib/app/pinnedItems";
import { sidebarTreeDisplayLabel, sidebarTreeSecondaryValue, sidebarTreeObjectCountText } from "@/lib/sidebar/sidebarTreeLabel";
import { oracleNavigationAuxiliaryText } from "@/lib/sidebar/oracleObjectNavigation";
import { shouldActivateTreeNodeOnSingleClick, sidebarTablePointerClickPolicy } from "@/lib/sidebar/treeNodeClick";

const { t } = useI18n();

const labelRef = ref<HTMLElement>();

const rowRef = ref<HTMLElement>();

const trailingCommentLayoutRef = ref<HTMLElement>();

const trailingCommentLeadingRef = ref<HTMLElement>();

const trailingCommentMaxWidth = ref(0);

const labelOverflowing = ref(false);

let labelResizeObserver: ResizeObserver | null = null;

let trailingCommentResizeObserver: ResizeObserver | null = null;

let labelMeasureFrame = 0;

let trailingCommentMeasureFrame = 0;

function cancelLabelOverflowMeasure() {
  if (!labelMeasureFrame) return;
  window.cancelAnimationFrame(labelMeasureFrame);
  labelMeasureFrame = 0;
}

function measureLabelOverflow(): boolean {
  const el = labelRef.value;
  if (!el || !shouldMeasureLabelOverflow()) return false;
  const style = window.getComputedStyle(el);
  if (style.overflowX === "visible" || style.textOverflow !== "ellipsis") return false;
  return el.scrollWidth - el.clientWidth > 2;
}

function updateLabelOverflow() {
  labelOverflowing.value = measureLabelOverflow();
}

function scheduleLabelOverflowMeasure() {
  if (typeof window === "undefined") {
    updateLabelOverflow();
    return;
  }
  cancelLabelOverflowMeasure();
  // Keep synchronous layout reads out of the hover path; they are expensive in
  // large virtualized sidebar trees, especially on Linux WebKitGTK without GPU help.
  labelMeasureFrame = window.requestAnimationFrame(() => {
    labelMeasureFrame = 0;
    updateLabelOverflow();
  });
}

function handleMouseEnter() {
  if (!shouldMeasureLabelOverflow()) {
    labelOverflowing.value = false;
    return;
  }
  updateLabelOverflow();
  if (typeof ResizeObserver !== "undefined" && labelRef.value && !labelResizeObserver) {
    labelResizeObserver = new ResizeObserver(scheduleLabelOverflowMeasure);
    labelResizeObserver.observe(labelRef.value);
  }
}

function handleMouseLeave() {
  labelResizeObserver?.disconnect();
  labelResizeObserver = null;
  cancelLabelOverflowMeasure();
}

const connectionStore = useConnectionStore();

const queryStore = useQueryStore();

const settingsStore = useSettingsStore();

const { toast } = useToast();

const useWindowsSidebarCommentFont = isWindows();

const props = defineProps<{
  node: TreeNode;
  depth: number;
  reorderDisabled?: boolean;
  moveToGroupOnly?: boolean;
  referenceDragDisabled?: boolean;
  pendingRename?: boolean;
  highlighted?: boolean;
  commentLabelWidth?: number;
  /** This row is rendered as the fixed database/schema context. */
  isStickyContext?: boolean;
}>();

const emit = defineEmits<{
  "rename-started": [];
  "group-created": [groupId: string];
  "context-menu": [event: MouseEvent, node: TreeNode];
}>();

const sidebarTreeRuntime = inject(sidebarTreeRuntimeKey);
if (!sidebarTreeRuntime) throw new Error("TreeItem must be rendered inside ConnectionTree");
const treeRuntime = sidebarTreeRuntime;
const sidebarTreeContext = inject(sidebarTreeContextKey, null);
const scopeRenameMenu = shallowRef<ContextMenuItem[]>([]);
const scopeRenameMenuOpen = ref(false);
const hasScopeActions = computed(() => {
  const node = props.node;
  if (sidebarScopeAliasTargets(node).length) return true;
  return postgresScopeRenameTargets(node, connectionStore.treeNodes, node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined).length > 0;
});

function setScopeRenameMenuOpen(open: boolean) {
  if (open) {
    const items = treeRuntime.buildContextMenu(props.node);
    scopeRenameMenu.value = sidebarTreeContext?.presentMenu?.(items, props.node.type) ?? items;
  }
  scopeRenameMenuOpen.value = open && scopeRenameMenu.value.length > 0;
}

function onScopeContextMenu(event: MouseEvent | KeyboardEvent) {
  if (!hasScopeActions.value) return;
  event.preventDefault();
  setScopeRenameMenuOpen(true);
}

const stopPasteHandlerRegistration = watch(
  () => props.node.id,
  (nodeId, _previousNodeId, onCleanup) => {
    const unregister = sidebarTreeContext?.registerPasteHandler?.(nodeId, () => treeRuntime.requestPaste(props.node));
    if (unregister) onCleanup(unregister);
  },
  { immediate: true },
);

const activeNode = shallowRef<TreeNode>(props.node);
const navigationSettings = computed(() => sidebarNavigationSettings(settingsStore.editorSettings, activeNode.value.connectionId));

const isDisabledTrigger = computed(() => {
  const current = activeNode.value;
  if (current.type !== "trigger") return false;
  const meta = (props.node.meta as TriggerInfo | undefined) ?? (current.meta as TriggerInfo | undefined);
  return meta?.enabled === false;
});

const showProductionBadge = computed(() => {
  const node = activeNode.value;
  return showSidebarRowProductionBadge(node, node.connectionId ? connectionStore.getConfig(node.connectionId) : undefined, props.isStickyContext);
});

// Object rows use an icon-only marker pinned to the row's trailing edge, so
// every production table lines up in one column instead of pushing the name
// aside at a different x per name length. Container rows keep the text badge.
const showProductionRowMarker = computed(() => showProductionBadge.value && !isSidebarProductionContainer(activeNode.value));

function currentDatabaseType(): DatabaseType | undefined {
  return activeNode.value.connectionId ? effectiveDatabaseTypeForConnection(connectionStore.getConfig(activeNode.value.connectionId)) : undefined;
}

function currentDriverProfile(): string | undefined {
  return activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId)?.driver_profile : undefined;
}

function externalTableKind(node: TreeNode): string | undefined {
  if (node.type !== "table") return;
  const kind = node.tableType
    ?.trim()
    .toUpperCase()
    .replace(/[\s_]+/g, " ");
  return kind === "FOREIGN TABLE" || kind === "EXTERNAL TABLE" ? kind : undefined;
}

function getIconInfo(node: TreeNode): { icon: any; colorClass: string } | null {
  switch (node.type) {
    case "connection":
      return null;
    case "connection-group":
      return { icon: node.isExpanded ? FolderOpen : FolderClosed, colorClass: "text-amber-500" };
    case "table-vgroup":
      return { icon: node.isExpanded ? FolderOpen : FolderClosed, colorClass: "text-emerald-500" };
    case "database":
      return objectIcons.DATABASE;
    case "tablespace":
      return { icon: Database, colorClass: "text-orange-500" };
    case "datafile":
      return { icon: FileCode, colorClass: "text-slate-500" };
    case "linked-server-root":
      return { icon: Network, colorClass: "text-blue-500" };
    case "linked-server":
      return { icon: Server, colorClass: "text-blue-400" };
    case "linked-server-catalog":
      return { icon: Database, colorClass: "text-yellow-500" };
    case "linked-server-schema":
      return { icon: node.isExpanded ? FolderOpen : FolderClosed, colorClass: "text-sky-400" };
    case "schema": {
      const databaseType = node.connectionId ? effectiveDatabaseTypeForConnection(connectionStore.getConfig(node.connectionId)) : undefined;
      if (isXuguPublicSynonymTreeNode(databaseType, node.type, node.schema)) return { icon: Link2, colorClass: "text-sky-500" };
      if (isXuguSchedulerJobTreeNode(databaseType, node.type, node.schema)) return { icon: CalendarClock, colorClass: "text-primary" };
      return node.isExpanded ? { ...objectIcons.SCHEMA, icon: FolderOpen } : objectIcons.SCHEMA;
    }
    case "table":
      if (externalTableKind(node)) return { icon: Link2, colorClass: "text-cyan-500" };
      return objectIcons.TABLE;
    case "view":
      return objectIcons.VIEW;
    case "materialized_view":
      return objectIcons.MATERIALIZED_VIEW;
    case "column": {
      const kind = sidebarColumnIndexKind(node);
      if (kind) return { icon: kind === "primary" ? Key : Hash, colorClass: columnIndexColorClass(kind) };
      return { icon: Columns3, colorClass: "text-muted-foreground" };
    }
    case "type-attribute":
      return { icon: Columns3, colorClass: "text-muted-foreground" };
    case "type-method":
      return { icon: Braces, colorClass: "text-amber-500" };
    case "type-attributes":
      return { icon: ListTree, colorClass: "text-green-400" };
    case "type-methods":
      return { icon: Braces, colorClass: "text-amber-500" };
    case "group-columns":
      return { icon: ListTree, colorClass: "text-green-400" };
    case "group-indexes":
      return { icon: Key, colorClass: "text-amber-500" };
    case "group-fkeys":
      return { icon: Link, colorClass: "text-blue-400" };
    case "group-triggers":
      return { icon: Zap, colorClass: "text-orange-400" };
    case "group-events":
      return objectIcons.EVENT;
    case "group-constraints":
      return { icon: Key, colorClass: "text-amber-500" };
    case "group-table-partitions":
    case "group-table-subpartitions":
      return { icon: node.isExpanded ? FolderOpen : FolderClosed, colorClass: "text-green-400" };
    case "object-browser":
      return { icon: TableProperties, colorClass: "text-primary" };
    case "user-admin":
      return { icon: UsersRound, colorClass: "text-primary" };
    case "xugu-user-admin":
      return { icon: ShieldCheck, colorClass: "text-primary" };
    case "dameng-users":
      return { icon: UsersRound, colorClass: "text-primary" };
    case "dameng-roles":
      return { icon: ShieldCheck, colorClass: "text-primary" };
    case "dameng-job-admin":
    case "database-job-admin":
      return { icon: CalendarClock, colorClass: "text-primary" };
    case "saved-sql-root":
      return { icon: node.isExpanded ? FolderOpen : FolderClosed, colorClass: "text-blue-500" };
    case "saved-sql-folder":
      return { icon: node.isExpanded ? FolderOpen : FolderClosed, colorClass: "text-blue-400" };
    case "saved-sql-file":
      return { icon: FileCode, colorClass: "text-blue-400" };
    case "index":
      return { icon: Key, colorClass: "text-amber-400" };
    case "fkey":
      return { icon: Link, colorClass: "text-blue-300" };
    case "trigger":
      return objectIcons.TRIGGER;
    case "event":
      return objectIcons.EVENT;
    case "redis-db":
      return { icon: Database, colorClass: "text-red-400" };
    case "mq-tenant":
      return { icon: FolderOpen, colorClass: "text-sky-400" };
    case "nacos-namespace":
      return { icon: FolderOpen, colorClass: "text-sky-500" };
    case "nacos-access-control":
      return { icon: ShieldCheck, colorClass: "text-sky-500" };
    case "etcd-root":
      return { icon: Database, colorClass: "text-sky-500" };
    case "etcd-dashboard":
      return { icon: Gauge, colorClass: "text-sky-500" };
    case "etcd-access-control":
      return { icon: ShieldCheck, colorClass: "text-sky-500" };
    case "zookeeper-root":
    case "consul-root":
      return { icon: Database, colorClass: "text-blue-500" };
    case "consul-overview":
      return { icon: Gauge, colorClass: "text-blue-500" };
    case "mongo-db":
      return { icon: Database, colorClass: "text-yellow-500" };
    case "mongo-gridfs":
    case "mongo-buckets":
      return { icon: Archive, colorClass: "text-cyan-500" };
    case "mongo-bucket":
      return { icon: Archive, colorClass: "text-cyan-400" };
    case "mongo-collection":
      return { icon: Table, colorClass: "text-green-400" };
    case "dynamodb-table":
      return { icon: Table, colorClass: "text-amber-500" };
    case "vector-collection":
      return { icon: TableProperties, colorClass: "text-cyan-400" };
    case "elasticsearch-index":
      return { icon: Table, colorClass: "text-emerald-400" };
    case "meilisearch-system":
      return { icon: Gauge, colorClass: "text-emerald-500" };
    case "procedure":
      return objectIcons.PROCEDURE;
    case "function":
    case "postgres-aggregate-functions":
      return objectIcons.FUNCTION;
    case "sequence":
      return objectIcons.SEQUENCE;
    case "oracle-db-links":
    case "oracle-db-link":
    case "synonym":
      return objectIcons.SYNONYM;
    case "job":
    case "native-job":
    case "native-job-group":
    case "native-job-scheduler":
      return { icon: Clock, colorClass: "text-orange-400" };
    case "package":
      return objectIcons.PACKAGE;
    case "package-body":
      return objectIcons.PACKAGE_BODY;
    case "oracle-shared-objects":
      return { icon: FolderOpen, colorClass: "text-muted-foreground" };
    case "type":
      return { icon: Braces, colorClass: "text-violet-500" };
    case "type-body":
      return { icon: FileCode, colorClass: "text-violet-400" };
    case "type-member":
      return { icon: Columns3, colorClass: "text-muted-foreground" };
    case "group-tables":
      return objectIcons.TABLE;
    case "group-dolt-system-tables":
      return { icon: Table, colorClass: "text-slate-500" };
    case "group-views":
      return objectIcons.VIEW;
    case "group-materialized-views":
      return { icon: Eye, colorClass: "text-indigo-500" };
    case "group-procedures":
      return objectIcons.PROCEDURE;
    case "group-functions":
      return objectIcons.FUNCTION;
    case "group-internal-functions":
      return { icon: Braces, colorClass: "text-emerald-500" };
    case "group-udf-functions":
      return { icon: Braces, colorClass: "text-orange-500" };
    case "group-sequences":
      return objectIcons.SEQUENCE;
    case "group-synonyms":
      return objectIcons.SYNONYM;
    case "group-jobs":
      return { icon: Clock, colorClass: "text-orange-400" };
    case "group-packages":
      return objectIcons.PACKAGE;
    case "group-package-bodies":
      return { icon: Package, colorClass: "text-cyan-500" };
    case "group-types":
      return { icon: Braces, colorClass: "text-violet-500" };
    case "group-database-indexes":
      return { icon: Key, colorClass: "text-amber-400" };
    case "group-partitions":
      return { icon: node.isExpanded ? FolderOpen : FolderClosed, colorClass: "text-green-400" };
    case "group-extensions":
    case "connection-extensions":
      return { icon: Package, colorClass: "text-violet-500" };
    case "process-list":
      return { icon: ListTree, colorClass: "text-sky-500" };
    case "server-dashboard":
      return { icon: Gauge, colorClass: "text-sky-500" };
    case "group-event-triggers":
      return { icon: Package, colorClass: "text-violet-500" };
    case "group-tablespaces":
      return { icon: Database, colorClass: "text-orange-500" };
    case "group-datafiles":
      return { icon: node.isExpanded ? FolderOpen : FolderClosed, colorClass: "text-slate-500" };
    case "extension":
      return { icon: Package, colorClass: "text-violet-400" };
    case "event-trigger":
      return { icon: Package, colorClass: "text-violet-400" };
    case "load-more":
      return { icon: Plus, colorClass: "text-primary" };
    default:
      return { icon: Database, colorClass: "text-muted-foreground" };
  }
}

function displayLabel(node: TreeNode): string {
  return sidebarTreeDisplayLabel(node, t, node.connectionId ? effectiveDatabaseTypeForConnection(connectionStore.getConfig(node.connectionId)) : undefined);
}

function treeNodeSecondaryValue(node: TreeNode): string | undefined {
  return sidebarTreeSecondaryValue(node, t, node.connectionId ? effectiveDatabaseTypeForConnection(connectionStore.getConfig(node.connectionId)) : undefined);
}

function databaseStatusText(node: TreeNode): string {
  return sqlServerDatabaseStatusText(node, t);
}

function isTableNameDisplayNode(node: TreeNode): boolean {
  return node.type === "table" || node.type === "view" || node.type === "materialized_view" || node.type === "mongo-collection" || node.type === "dynamodb-table" || node.type === "vector-collection" || node.type === "elasticsearch-index";
}

function visibleLabel(node: TreeNode): string {
  const withValidity = (label: string) => (node.valid === false ? `${label} · INVALID` : label);
  if (isTableNameDisplayNode(node)) {
    return withValidity(sidebarDisplayTableName(node.label, navigationSettings.value.sidebarHiddenTablePrefixes));
  }
  return withValidity(displayLabel(node));
}

let labelHighlightCache: { node: TreeNode; matcher: SidebarNodeHighlightMatcher; text: string; prefixesKey: string | null; result: SidebarSearchHighlightSegment[] | null } | null = null;
let commentHighlightCache: { node: TreeNode; matcher: SidebarNodeHighlightMatcher; text: string; result: SidebarSearchHighlightSegment[] | null } | null = null;
let secondaryHighlightCache: { node: TreeNode; matcher: SidebarNodeHighlightMatcher; text: string; aliasesKey: string | null; result: SidebarSearchHighlightSegment[] | null } | null = null;

function labelHighlightSegments(node: TreeNode): SidebarSearchHighlightSegment[] | null {
  const matcher = sidebarTreeContext?.getSearchHighlight?.(node);
  if (!matcher) {
    labelHighlightCache = null;
    return null;
  }
  if (isTableNameDisplayNode(node)) {
    const rawLabel = node.label;
    const prefixes = navigationSettings.value.sidebarHiddenTablePrefixes;
    const prefixesKey = prefixes.length > 0 ? prefixes.join("\0") : "";
    if (labelHighlightCache && labelHighlightCache.node === node && labelHighlightCache.matcher === matcher && labelHighlightCache.text === rawLabel && labelHighlightCache.prefixesKey === prefixesKey) {
      return labelHighlightCache.result;
    }
    const ranges = matcher.matchLabel(rawLabel);
    let result: SidebarSearchHighlightSegment[] | null = null;
    if (ranges.length > 0) {
      const hiddenPrefixLength = sidebarHiddenTablePrefixLength(rawLabel, prefixes);
      const displayed = hiddenPrefixLength > 0 ? `...${rawLabel.slice(hiddenPrefixLength)}` : rawLabel;
      result = buildHighlightSegments(displayed, projectHiddenPrefixHighlightRanges(rawLabel.length, hiddenPrefixLength, ranges));
    }
    labelHighlightCache = { node, matcher, text: rawLabel, prefixesKey, result };
    return result;
  }
  const text = displayLabel(node);
  if (labelHighlightCache && labelHighlightCache.node === node && labelHighlightCache.matcher === matcher && labelHighlightCache.text === text && labelHighlightCache.prefixesKey === null) {
    return labelHighlightCache.result;
  }
  const result = buildHighlightSegments(text, matcher.matchLabel(text));
  labelHighlightCache = { node, matcher, text, prefixesKey: null, result };
  return result;
}

function commentHighlightSegments(node: TreeNode, comment: string | null): SidebarSearchHighlightSegment[] | null {
  if (!comment) {
    commentHighlightCache = null;
    return null;
  }
  const matcher = sidebarTreeContext?.getSearchHighlight?.(node);
  if (!matcher?.matchComment) {
    commentHighlightCache = null;
    return null;
  }
  if (commentHighlightCache && commentHighlightCache.node === node && commentHighlightCache.matcher === matcher && commentHighlightCache.text === comment) {
    return commentHighlightCache.result;
  }
  const result = buildHighlightSegments(comment, matcher.matchComment(comment));
  commentHighlightCache = { node, matcher, text: comment, result };
  return result;
}

function secondaryHighlightSegments(node: TreeNode, secondary: string | undefined): SidebarSearchHighlightSegment[] | null {
  if (!secondary) {
    secondaryHighlightCache = null;
    return null;
  }
  const matcher = sidebarTreeContext?.getSearchHighlight?.(node);
  if (!matcher?.matchSecondary) {
    secondaryHighlightCache = null;
    return null;
  }
  const aliases = node.type === "elasticsearch-index" ? node.searchAliases : undefined;
  const aliasesKey = aliases?.length ? aliases.join("\0") : null;
  if (secondaryHighlightCache && secondaryHighlightCache.node === node && secondaryHighlightCache.matcher === matcher && secondaryHighlightCache.text === secondary && secondaryHighlightCache.aliasesKey === aliasesKey) {
    return secondaryHighlightCache.result;
  }
  const result = aliases?.length ? buildHighlightSegments(secondary, matchJoinedAliasHighlightRanges(aliases, matcher.matchSecondary)) : buildHighlightSegments(secondary, matcher.matchSecondary(secondary));
  secondaryHighlightCache = { node, matcher, text: secondary, aliasesKey, result };
  return result;
}

function hasActiveObjectNameFilter(node: TreeNode): boolean {
  if (!supportsSidebarObjectNameFilter(node) || !node.connectionId || !hasTreeNodeDatabaseContext(node)) return false;
  const filter = connectionStore.tableNameFilterForScope({
    connectionId: node.connectionId,
    database: node.database,
    schema: node.schema,
    nodeKind: node.type,
    catalog: node.catalog,
  });
  return !!filter && (filter.includePatterns.length > 0 || filter.excludePatterns.length > 0);
}

function cleanTooltipValue(value: string | number | null | undefined): string {
  return String(value ?? "").trim();
}

function formatXuguStorageDetailValue(key: string, value: string): string {
  if (key === "currentSize" || key === "maxSize" || key === "stepSize") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      if (key === "maxSize" && numeric === -1) return t("tree.xuguStorage.unlimited");
      return `${numeric} MB`;
    }
  }
  if (key === "mediaError") {
    const normalized = value.toUpperCase();
    if (["F", "FALSE", "0", "N"].includes(normalized)) return t("tree.xuguStorage.no");
    if (["T", "TRUE", "1", "Y"].includes(normalized)) return t("tree.xuguStorage.yes");
  }
  return value;
}

function sidebarColumnIndexKind(node: TreeNode): TreeNode["columnIndexKind"] {
  if (node.type !== "column") return;
  return node.columnIndexKind ?? ((node.meta as ColumnInfo | undefined)?.is_primary_key ? "primary" : undefined);
}

const scopedDirectoryBadge = computed(() => oracleScopedDirectoryText(props.node, t));

const detailTooltip = computed(() => {
  const node = activeNode.value;
  if (node.type === "connection" && node.connectionId) {
    const config = connectionStore.getConfig(node.connectionId);
    if (!config) return null;
    const visibleFilterSummary = connectionCanConfigureSidebarVisibleDatabases(config.db_type) || config.db_type === "nacos" ? connectionStore.getSidebarVisibleFilterSummary(node.connectionId) : null;
    const visibleFilterRow: ConnectionDetailRow | null =
      visibleFilterSummary?.selected != null && visibleFilterSummary.total != null
        ? {
            label: t(visibleFilterSummary.mode === "namespace" ? "nacos.nacosVisibleNamespacesDetailLabel" : visibleFilterSummary.mode === "schema" ? "visibleSchemas.detailLabel" : "visibleDatabases.detailLabel"),
            value: `${visibleFilterSummary.selected}/${visibleFilterSummary.total}`,
            action: () => treeRuntime.openPrimaryVisibleFilter(node),
            actionLabel: t(visibleFilterSummary.mode === "namespace" ? "nacos.nacosVisibleNamespacesDetailActionLabel" : visibleFilterSummary.mode === "schema" ? "visibleSchemas.detailActionLabel" : "visibleDatabases.detailActionLabel", { connection: config.name }),
          }
        : null;
    const rows = connectionDetailRows(config, t, visibleFilterRow ?? undefined);
    return { rows };
  }
  if (node.type === "trigger" && node.meta && node.connectionId && effectiveDatabaseTypeForConnection(connectionStore.getConfig(node.connectionId)) === "xugu") {
    const trigger = node.meta as TriggerInfo;
    const hasXuguDetails = trigger.level != null || trigger.condition != null || trigger.language != null || trigger.enabled != null || trigger.valid != null || trigger.created_at != null || trigger.comment != null;
    if (!hasXuguDetails) return null;
    const rows: ConnectionDetailRow[] = [
      { label: t("objects.name"), value: visibleLabel(node) },
      { label: t("objects.triggerTiming"), value: cleanTooltipValue(trigger.timing) },
      { label: t("objects.triggerEvent"), value: cleanTooltipValue(trigger.event) },
      { label: t("objects.triggerLevel"), value: cleanTooltipValue(trigger.level) },
      { label: t("objects.triggerStatus"), value: trigger.enabled == null ? "" : t(trigger.enabled ? "objects.enabled" : "objects.disabled") },
      { label: t("objects.validity"), value: trigger.valid == null ? "" : t(trigger.valid ? "objects.valid" : "objects.invalid") },
      { label: t("objects.triggerCondition"), value: cleanTooltipValue(trigger.condition), multiline: true },
      { label: t("objects.triggerLanguage"), value: cleanTooltipValue(trigger.language) },
      { label: t("objects.createdAt"), value: cleanTooltipValue(trigger.created_at) },
      { label: t("objects.comment"), value: cleanTooltipValue(trigger.comment), multiline: true },
    ].filter((row) => row.value);
    return rows.length ? { rows } : null;
  }
  if (node.type === "tablespace" && node.xuguTablespace && node.connectionId && effectiveDatabaseTypeForConnection(connectionStore.getConfig(node.connectionId)) === "xugu") {
    const rows: ConnectionDetailRow[] = xuguTablespaceDetailRows(node.xuguTablespace).map((row) => ({
      label: t(`tree.xuguStorage.${row.key}`),
      value: formatXuguStorageDetailValue(row.key, row.value),
      multiline: row.multiline,
    }));
    return rows.length ? { rows } : null;
  }
  if (node.type === "datafile" && node.xuguDatafile && node.connectionId && effectiveDatabaseTypeForConnection(connectionStore.getConfig(node.connectionId)) === "xugu") {
    const rows: ConnectionDetailRow[] = xuguDatafileDetailRows(node.xuguDatafile).map((row) => ({
      label: t(`tree.xuguStorage.${row.key}`),
      value: formatXuguStorageDetailValue(row.key, row.value),
      multiline: row.multiline,
    }));
    return rows.length ? { rows } : null;
  }
  if (node.type === "elasticsearch-index") {
    const aliases = elasticsearchIndexAliasLabel(node);
    if (!aliases) return null;
    return {
      rows: [
        { label: t("objects.name"), value: visibleLabel(node) },
        { label: t("tree.elasticsearchAlias"), value: aliases },
      ],
    };
  }
  if (node.type === "native-job-group") {
    const rows = [...(node.comment ? [{ label: t("objects.type"), value: node.comment }] : []), ...(node.database ? [{ label: t("connection.database"), value: node.database }] : [])];
    return rows.length ? { rows } : null;
  }
  const column = node.type === "column" ? (node.meta as ColumnInfo | undefined) : undefined;
  const indexKind = sidebarColumnIndexKind(node);
  const comment = column && "comment" in column ? column.comment : node.comment;
  const tableKind = externalTableKind(node);
  if ((!comment && !column && !tableKind) || !isSidebarCommentSupportedType(node.type)) return null;
  const rows: ConnectionDetailRow[] = [
    { label: t("connection.name"), value: visibleLabel(node) },
    ...(tableKind ? [{ label: t("postgresForeignTable.tableKind"), value: tableKind }] : []),
    ...(column ? [{ label: t("structureEditor.nullable"), value: t(column.is_nullable ? "structureEditor.nullable" : "structureEditor.notNull") }] : []),
    ...(indexKind ? [{ label: t("tree.indexes"), value: t(indexKind === "primary" ? "grid.columnPrimaryIndex" : indexKind === "unique" ? "grid.columnUniqueIndex" : "grid.columnRegularIndex") }] : []),
    { label: t("structureEditor.comment"), value: cleanTooltipValue(comment), multiline: true },
  ].filter((row) => row.value);
  return { rows };
});

const sidebarHoverTooltipDelayMs = computed(() => resolveHoverTooltipDelayMs(settingsStore.editorSettings.hoverTooltipDelayMs, SIDEBAR_HOVER_TOOLTIP_DEFAULT_DELAY_MS));

function isTooltipDisabled(): boolean {
  if (!settingsStore.editorSettings.sidebarShowTooltips) return true;
  if (detailTooltip.value?.rows.length) return isRenamingGroup.value;
  return isRenamingGroup.value || !labelOverflowing.value;
}

function visibleTreeNodes(): TreeNode[] {
  if (sidebarTreeContext) return sidebarTreeContext.getVisibleNodes();
  return flattenTree(connectionStore.treeNodes).map((item) => item.node);
}

function connectionIdsForSelection(): Set<string> {
  return new Set(connectionStore.connections.map((connection) => connection.id));
}

function connectionGroupIdsForSelection(): Set<string> {
  return new Set(connectionStore.sidebarLayout.groups.map((group) => group.id));
}

function selectSingleTreeNode(node: TreeNode) {
  // Re-clicking the selected row should not replace the selection array and
  // force visible tree rows to recompute.
  if (!connectionStore.connectionMultiSelectActive && connectionStore.selectedTreeNodeId === node.id && connectionStore.treeSelectionAnchorId === node.id && connectionStore.selectedTreeNodeIds.length === 1 && connectionStore.selectedTreeNodeIds[0] === node.id) {
    return;
  }
  connectionStore.connectionMultiSelectActive = false;
  connectionStore.selectedTreeNodeId = node.id;
  connectionStore.selectedTreeNodeIds = [node.id];
  connectionStore.treeSelectionAnchorId = node.id;
}

function toggleTreeNodeSelection(node: TreeNode) {
  if (!supportsSidebarModifierSelection(node)) {
    selectSingleTreeNode(node);
    return;
  }
  const ids = new Set(connectionStore.selectedTreeNodeIds);
  if (ids.has(node.id)) ids.delete(node.id);
  else ids.add(node.id);
  const filteredIds = filterSidebarModifierSelectionIds(visibleTreeNodes(), [...ids]);
  applyTreeNodeSelection(
    connectionStore,
    {
      nodeIds: filteredIds.length ? filteredIds : [node.id],
      activeNodeId: node.id,
      anchorNodeId: node.id,
    },
    connectionIdsForSelection(),
    connectionGroupIdsForSelection(),
  );
}

function selectTreeNodeRange(node: TreeNode) {
  if (!supportsSidebarModifierSelection(node)) {
    selectSingleTreeNode(node);
    return;
  }
  const visible = visibleTreeNodes();
  const anchorId = connectionStore.treeSelectionAnchorId || connectionStore.selectedTreeNodeId || node.id;
  const currentIndex = sidebarTreeContext ? sidebarTreeContext.getVisibleNodeIndex(node.id) : -1;
  const anchorIndex = sidebarTreeContext ? sidebarTreeContext.getVisibleNodeIndex(anchorId) : -1;

  if (sidebarTreeContext && currentIndex >= 0 && anchorIndex >= 0) {
    applyTreeNodeSelection(
      connectionStore,
      {
        nodeIds: filterSidebarModifierSelectionIds(visible, treeSelectionRangeIdsByIndex(visible, currentIndex, anchorIndex, node.id)),
        activeNodeId: node.id,
        anchorNodeId: anchorId,
      },
      connectionIdsForSelection(),
      connectionGroupIdsForSelection(),
    );
    return;
  }

  if (!visible.some((item) => item.id === anchorId) || !visible.some((item) => item.id === node.id)) {
    selectSingleTreeNode(node);
    return;
  }

  const rangeIds = filterSidebarModifierSelectionIds(visible, treeSelectionRangeIds(visible, node.id, anchorId, connectionStore.selectedTreeNodeId));
  applyTreeNodeSelection(
    connectionStore,
    {
      nodeIds: rangeIds,
      activeNodeId: node.id,
      anchorNodeId: anchorId,
    },
    connectionIdsForSelection(),
    connectionGroupIdsForSelection(),
  );
}

function selectedConnectionIdsForAction(): string[] {
  const connectionIds = new Set(connectionStore.connections.map((connection) => connection.id));
  return connectionStore.selectedTreeNodeIds.filter((id) => connectionIds.has(id));
}

const isConnectionSelectionChecked = computed(() => {
  if (!isConnectionMultiSelectActive() || activeNode.value.type !== "connection" || !activeNode.value.connectionId) return false;
  return connectionStore.selectedTreeNodeIds.includes(activeNode.value.connectionId);
});

function isConnectionGroupMultiSelectActive(): boolean {
  if (!connectionStore.connectionMultiSelectActive) return false;
  const firstSelectedId = connectionStore.selectedTreeNodeIds[0];
  return !!firstSelectedId && connectionStore.sidebarLayout.groups.some((group) => group.id === firstSelectedId);
}

function isConnectionMultiSelectActive(): boolean {
  return connectionStore.connectionMultiSelectActive && !isConnectionGroupMultiSelectActive();
}

function toggleConnectionMultiSelection(event: MouseEvent) {
  event.preventDefault();
  event.stopPropagation();
  if (activeNode.value.type !== "connection" || !activeNode.value.connectionId) return;

  // Keep connection-id normalization off the row render path; this handler only
  // runs when the checkbox is clicked, while the checked state updates often.
  const current = { connectionIds: selectedConnectionIdsForAction(), active: connectionStore.connectionMultiSelectActive };
  applyConnectionMultiSelection(connectionStore, connectionMultiSelectionAfterToggle(current, activeNode.value.connectionId));
  rowRef.value?.focus({ preventScroll: true });
}

const groupConnectionIds = computed(() => {
  if (activeNode.value.type !== "connection-group") return [];
  const ids = connectionIdsUnderGroup(connectionStore.sidebarLayout, activeNode.value.id);
  const projectedConnectionIds = sidebarTreeContext?.getProjectedConnectionIds?.();
  return projectedConnectionIds ? ids.filter((id) => projectedConnectionIds.has(id)) : ids;
});

const groupConnectionCounts = computed(() => connectionGroupConnectionCounts(groupConnectionIds.value, connectionStore.connectedIds));

const groupConnectionCountLabel = computed(() => sidebarGroupConnectionCountLabel(activeNode.value.type, settingsStore.editorSettings.sidebarShowGroupConnectionCounts, groupConnectionIds.value, connectionStore.connectedIds));

const connectionGroupSelectionState = computed<"none" | "partial" | "all">(() => {
  const ids = groupConnectionIds.value;
  if (ids.length === 0) return "none";
  const selectedIds = connectionStore.selectedTreeNodeIdsSet;
  const selectedCount = ids.filter((id) => selectedIds.has(id)).length;
  if (selectedCount === 0) return "none";
  if (selectedCount === ids.length) return "all";
  return "partial";
});

function toggleConnectionGroupMultiSelection(event: MouseEvent) {
  event.preventDefault();
  event.stopPropagation();
  if (activeNode.value.type !== "connection-group") return;

  const ids = groupConnectionIds.value;
  if (ids.length === 0) return;

  // 当前是分组多选（Ctrl/Shift 框选分组行）时，改为级联选中连接并重新开始
  const baseConnectionIds = isConnectionMultiSelectActive() ? selectedConnectionIdsForAction() : [];
  const next = new Set(baseConnectionIds);
  const allSelected = ids.every((id) => next.has(id));
  if (allSelected) {
    // 分组下连接已全部勾选：取消勾选这些连接，保留其他已勾选的连接
    for (const id of ids) next.delete(id);
  } else {
    // 分组下连接未全部勾选：级联勾选全部连接，并保留其他已勾选的连接
    for (const id of ids) next.add(id);
    // 自动展开该分组及含连接的子分组：折叠状态下选中的连接不可见，
    // 会被树的选择修剪逻辑清空，展开后选择才能保留并可被右键操作
    connectionStore.expandConnectionGroups(connectionBearingGroupIdsUnder(connectionStore.sidebarLayout, activeNode.value.id));
  }

  const connectionIds = [...next];
  applyConnectionMultiSelection(connectionStore, {
    connectionIds,
    activeConnectionId: connectionIds[0] ?? null,
    anchorConnectionId: connectionIds[0] ?? null,
    active: connectionIds.length > 0,
  });
  rowRef.value?.focus({ preventScroll: true });
}

async function cancelConnectionAttempt() {
  if (!activeNode.value.connectionId) return;
  try {
    const cancelled = await connectionStore.cancelConnecting(activeNode.value.connectionId);
    if (cancelled) toast(t("connection.connectCancelled"), 2000);
  } catch (e: any) {
    toast(t("connection.saveFailed", { message: e?.message || String(e) }), 5000);
  }
}

const canExpand = computed(() =>
  canSidebarTreeNodeShowExpander(activeNode.value, {
    databaseType: currentDatabaseType(),
    childrenLoaded: connectionStore.isTreeNodeChildrenLoaded(activeNode.value.id),
    hasActiveChildSearch: Boolean(connectionStore.sidebarTableSearchQueries?.[activeNode.value.id]?.trim()),
  }),
);

const isPinned = computed(() => activeNode.value.pinned || connectionStore.isTreeNodePinned(activeNode.value));

const isNodeDefaultDatabase = computed(
  () =>
    (activeNode.value.type === "database" || activeNode.value.type === "redis-db" || activeNode.value.type === "mongo-db") &&
    !!activeNode.value.connectionId &&
    typeof activeNode.value.database === "string" &&
    connectionStore.isDefaultDatabase(activeNode.value.connectionId, activeNode.value.database),
);
function isNodeDefaultSchema(): boolean {
  return activeNode.value.type === "schema" && !!activeNode.value.connectionId && !!activeNode.value.schema && connectionStore.isDefaultSchema(activeNode.value.connectionId, activeNode.value.schema);
}

// #7490: on Oracle-family connections whose schemas are database users, bold the
// schema node matching the login user so it stands out among many user schemas.
// Kept as a plain function call (not a computed) so TreeItem stays within the
// top-level computed budget asserted by sidebarRuntimeDecomposition.
function isLoginUserNode(): boolean {
  return isLoginUserSchemaNode(activeNode.value, activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined);
}

const trailingComment = computed(() => {
  if (!navigationSettings.value.sidebarObjectInfoMode.startsWith("comment-")) return null;
  return sidebarTreeNodeComment(activeNode.value, settingsStore.editorSettings.sidebarShowConnectionNotes);
});

const connectionEndpointText = computed(() => {
  if (activeNode.value.type !== "connection" || !settingsStore.editorSettings.sidebarShowConnectionEndpoints) return null;
  return connectionEndpointUserLabel(activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined) || null;
});

function isRightAlignedComment(): boolean {
  return navigationSettings.value.sidebarObjectInfoMode === "comment-right" && !!trailingComment.value;
}

function cancelTrailingCommentMeasure() {
  if (!trailingCommentMeasureFrame) return;
  window.cancelAnimationFrame(trailingCommentMeasureFrame);
  trailingCommentMeasureFrame = 0;
}

function measureTrailingCommentLayout() {
  const container = trailingCommentLayoutRef.value;
  const leading = trailingCommentLeadingRef.value;
  if (!isRightAlignedComment() || !container || !leading) {
    trailingCommentMaxWidth.value = 0;
    return;
  }
  trailingCommentMaxWidth.value = usesFullWidthLabel.value ? sidebarRightCommentMaxWidthPx : trailingCommentAvailableWidth(container.clientWidth, leading.scrollWidth);
}

function scheduleTrailingCommentMeasure() {
  if (typeof window === "undefined") {
    measureTrailingCommentLayout();
    return;
  }
  cancelTrailingCommentMeasure();
  trailingCommentMeasureFrame = window.requestAnimationFrame(() => {
    trailingCommentMeasureFrame = 0;
    measureTrailingCommentLayout();
  });
}

function refreshTrailingCommentMeasurement() {
  trailingCommentResizeObserver?.disconnect();
  trailingCommentResizeObserver = null;

  const container = trailingCommentLayoutRef.value;
  const leading = trailingCommentLeadingRef.value;
  if (!isRightAlignedComment() || !container || !leading) {
    trailingCommentMaxWidth.value = 0;
    return;
  }

  scheduleTrailingCommentMeasure();
  if (typeof ResizeObserver !== "undefined") {
    trailingCommentResizeObserver = new ResizeObserver(scheduleTrailingCommentMeasure);
    trailingCommentResizeObserver.observe(container);
    trailingCommentResizeObserver.observe(leading);
  }
}

function formattedObjectStorage(): string {
  const mode = navigationSettings.value.sidebarObjectInfoMode;
  if ((mode !== "size" && mode !== "comment-and-size") || (activeNode.value.type !== "database" && activeNode.value.type !== "table" && activeNode.value.type !== "materialized_view")) return "";
  return formatSidebarObjectStorage(connectionStore.sidebarTableSizeBytes(activeNode.value));
}

// 连接节点不参与 aligned 对齐：顶层连接各自独立，按同层最大 label 宽对齐只会让短连接名
// 后留下一大段空白。无论全局是 aligned 还是 inline，连接节点的 comment 都紧跟 label。
const alignedCommentLabelWidth = computed(() => (navigationSettings.value.sidebarObjectInfoMode === "comment-aligned" && activeNode.value.type !== "connection" ? props.commentLabelWidth : undefined));

function alignedCommentLeadingStyle(): { width: string } | { maxWidth: string } | undefined {
  if (!usesFullWidthLabel.value && navigationSettings.value.sidebarObjectInfoMode === "comment-and-size" && trailingComment.value) {
    // Reserve the inline comment's margin so a long name cannot push into the size column.
    return { maxWidth: "max(0px, calc(100% - 1rem))" };
  }
  const width = alignedCommentLeadingWidth(alignedCommentLabelWidth.value, canTreeNodePin(activeNode.value.type));
  return width === undefined ? undefined : { width: `${width}px` };
}

function hasTrailingMetadata(): boolean {
  return !!trailingComment.value || !!formattedObjectStorage();
}

const usesFullWidthLabel = computed(() => usesFullWidthTreeLabel(activeNode.value.type, settingsStore.editorSettings.sidebarAllowHorizontalScroll, hasTrailingMetadata()));

const isCompactSidebar = computed(() => settingsStore.editorSettings.sidebarDensity === "compact");

const isConnectionRow = computed(() => activeNode.value.type === "connection" || activeNode.value.type === "connection-group");
const rowWidthClass = computed(() => (usesFullWidthLabel.value ? "w-max min-w-full" : "w-full min-w-0 tree-row-viewport"));

const labelWidthClass = computed(() => {
  // aligned 模式靠 leading 块固定宽度对齐 comment 列，label 需 flex-1 撑满 leading 块；
  // inline/right 模式 leading 块无固定宽度，label 用 shrink 让 comment 紧跟 label，
  // 避免 label flex-1 把 leading 块撑到整行、comment 被推到视口最右端。
  const alignLeading = alignedCommentLabelWidth.value !== undefined;
  return treeLabelWidthClass({ fullWidth: usesFullWidthLabel.value, hasTrailingComment: hasTrailingMetadata(), hasInlineAction: isPinned.value, alignLeading });
});

watch(() => [settingsStore.editorSettings.sidebarAllowHorizontalScroll, isRightAlignedComment(), visibleLabel(activeNode.value), trailingComment.value, trailingCommentLayoutRef.value, trailingCommentLeadingRef.value], refreshTrailingCommentMeasurement, { flush: "post", immediate: true });

const paddingLeft = computed(() => treeItemPaddingLeft(props.depth, settingsStore.editorSettings.sidebarIndent));

const tableSearchParentId = computed(() => activeNode.value.tableSearchParentId || "");

const tableSearchValue = computed(() => {
  const parentId = tableSearchParentId.value;
  if (activeNode.value.indexSearchOnly) return sidebarTreeContext?.getIndexSearchQuery?.(parentId) ?? "";
  return parentId ? connectionStore.sidebarTableSearchQueries[parentId] || "" : "";
});

const isConnecting = computed(() => activeNode.value.type === "connection" && !!activeNode.value.connectionId && connectionStore.connectingIds.has(activeNode.value.connectionId));

const iconConnection = computed(() => (activeNode.value.type === "connection" && activeNode.value.connectionId ? connectionStore.getConfig(activeNode.value.connectionId) : undefined));
const isConnectionConnected = computed(() => !!activeNode.value.connectionId && connectionStore.connectedIds.has(activeNode.value.connectionId));
const connectionIconStyle = computed(() => settingsStore.editorSettings.sidebarConnectionIconStyle);
const treeIconSize = computed(() => sidebarTreeIconSize(activeNode.value.type, iconConnection.value, connectionIconStyle.value));

const isConnectionReadonly = computed(() => activeNode.value.type === "connection" && !!activeNode.value.connectionId && (mysqlDataCharsetEnabled(connectionStore.getConfig(activeNode.value.connectionId)) || (connectionStore.getConfig(activeNode.value.connectionId)?.read_only ?? false)));

const databaseOpenVisual = computed(() => {
  const databaseOpen = isSidebarDatabaseOpenForVisual(activeNode.value, connectionStore.isTreeNodeChildrenLoaded, queryStore.openDatabaseKeys);
  const infoClass = getIconInfo(activeNode.value)?.colorClass;
  return {
    iconClass: activeNode.value.type !== "database" || databaseOpen ? infoClass : "text-muted-foreground/65",
    showsIndicator: databaseOpen,
  };
});

const connectionColor = computed(() => {
  const connectionId = activeNode.value.connectionId;
  const explicitColor = connectionId && settingsStore.editorSettings.colorizeConnectionSidebar ? connectionStore.getConfig(connectionId)?.color : undefined;
  return explicitColor || activeNode.value.sidebarColor || "";
});

const isActiveConnectionScope = computed(() => !!activeNode.value.connectionId && connectionStore.activeConnectionId === activeNode.value.connectionId);

const selectionVisual = computed(() => {
  const selected = connectionStore.selectedTreeNodeId === activeNode.value.id;
  const multiSelected = connectionStore.selectedTreeNodeIdsSet.has(activeNode.value.id);
  return {
    selected,
    multiSelected,
    // The active row can remain the keyboard lead after Ctrl/Cmd toggles it
    // out of the selection. Only actual members should keep the highlight.
    rowSelected: connectionStore.selectedTreeNodeIds.length > 0 ? multiSelected : selected,
    usesSelectionSetHighlight: connectionStore.connectionMultiSelectActive || connectionStore.selectedTreeNodeIds.length > 1,
  };
});

const rowStyle = computed(() => {
  const color = connectionColor.value;
  const backgroundColor = hexToRgba(color, isActiveConnectionScope.value ? 0.14 : 0.08);
  return {
    paddingLeft: paddingLeft.value,
    paddingRight: props.isStickyContext && !showProductionBadge.value ? "72px" : showProductionRowMarker.value || (activeNode.value.type === "connection" && showProductionBadge.value) ? "8px" : trailingComment.value ? "12px" : undefined,
    "--tree-connection-row-bg": backgroundColor,
    "--tree-connection-row-hover-bg": hexToRgba(color, isActiveConnectionScope.value ? 0.2 : 0.16),
    "--tree-connection-active-bg": hexToRgba(color, 0.18),
    "--tree-connection-active-focus-bg": hexToRgba(color, 0.22),
  };
});

const tableSearchStyle = computed(() => {
  const color = connectionColor.value;
  const rowBackgroundColor = color ? hexToRgba(color, isActiveConnectionScope.value ? 0.14 : 0.08) : "transparent";
  return {
    "--tree-table-search-row-bg": rowBackgroundColor,
    "--tree-table-search-input-bg": color ? hexToRgba(color, isActiveConnectionScope.value ? 0.05 : 0.03) : "color-mix(in srgb, var(--background) 56%, transparent)",
    "--tree-table-search-border": color ? hexToRgba(color, isActiveConnectionScope.value ? 0.12 : 0.08) : "color-mix(in srgb, var(--border) 36%, transparent)",
  };
});

function updateTableSearchQuery(value: string | number) {
  const parentId = tableSearchParentId.value;
  if (!parentId) return;
  const query = String(value);
  if (activeNode.value.indexSearchOnly) {
    sidebarTreeContext?.setIndexSearchQuery?.(parentId, query);
    return;
  }
  if (sidebarTreeContext?.setTableSearchQuery) {
    sidebarTreeContext.setTableSearchQuery(parentId, query, settingsStore.editorSettings.sidebarTableSearchLocal);
    return;
  }
  connectionStore.setSidebarTableSearchQuery(parentId, query);
  if (!settingsStore.editorSettings.sidebarTableSearchLocal) void connectionStore.refreshSidebarTableSearch(parentId);
}

function updateTableSearchLocal(value: boolean) {
  settingsStore.updateEditorSettings({ sidebarTableSearchLocal: value });
  updateTableSearchQuery(tableSearchValue.value);
}

function refreshTableSearchIndex() {
  const parentId = tableSearchParentId.value;
  if (parentId) sidebarTreeContext?.refreshTableSearchIndex?.(parentId);
}

function clearTableSearchQuery() {
  updateTableSearchQuery("");
}

function onTableSearchControlKeydown(event: KeyboardEvent) {
  if (isFocusSearchShortcut(event, settingsStore.editorSettings.shortcuts)) {
    event.preventDefault();
    const control = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    const input = control?.querySelector<HTMLInputElement>("[data-sidebar-table-search-parent-id]");
    input?.focus();
    input?.select();
    event.stopPropagation();
    return;
  }
  if (isCancelSearchShortcut(event)) {
    if (tableSearchValue.value) {
      event.preventDefault();
      clearTableSearchQuery();
    }
    event.stopPropagation();
    return;
  }
  if (handleTextInputCaseShortcut(event, settingsStore.editorSettings.shortcuts)) return;
  // Let the app-level shortcut handler open the database default query while
  // the table-search input remains focused. Other tree-local key handling
  // must stay contained in the search control.
  if (isExecuteSqlShortcut(event, settingsStore.editorSettings.shortcuts)) return;
  event.stopPropagation();
}

// --- Connection Group Management ---
const isRenamingGroup = ref(false);

const isRenamingSavedSql = ref(false);

const isRenamingConnection = ref(false);

const renameInput = ref("");

const renameInputRef = ref<HTMLInputElement>();

/** Snapshot of the row being renamed: reprojecting the tree mid-rename recycles activeNode. */
const renameTargetNode = shallowRef<TreeNode | null>(null);

function restoreRowFocus() {
  void nextTick(() => {
    // Only reclaim focus when it is genuinely lost (fell back to <body>).
    // A blur triggered by the user focusing something else (editor, search
    // box, Tab navigation) must keep that target focused.
    if (document.activeElement && document.activeElement !== document.body) return;
    rowRef.value?.focus({ preventScroll: true });
  });
}

function startRenameGroup() {
  renameTargetNode.value = activeNode.value;
  renameInput.value = activeNode.value.label;
  isRenamingGroup.value = true;
  emit("rename-started");
  focusSidebarRenameInput(() => (isRenamingGroup.value ? renameInputRef.value : undefined));
}

function startRenameSavedSql() {
  if (activeNode.value.type !== "saved-sql-file" || !activeNode.value.savedSqlId) return;
  renameInput.value = stripSqlExtension(activeNode.value.label);
  isRenamingSavedSql.value = true;
  emit("rename-started");
  focusSidebarRenameInput(() => (isRenamingSavedSql.value ? renameInputRef.value : undefined));
}

function startRenameConnection() {
  if (activeNode.value.type !== "connection" || !activeNode.value.connectionId) return;
  renameInput.value = activeNode.value.label;
  isRenamingConnection.value = true;
  emit("rename-started");
  focusSidebarRenameInput(() => (isRenamingConnection.value ? renameInputRef.value : undefined));
}

watch(
  () => props.pendingRename,
  (pending) => {
    if (!pending) return;
    if (activeNode.value.type === "connection-group") startRenameGroup();
    else if (activeNode.value.type === "saved-sql-file") startRenameSavedSql();
    else if (activeNode.value.type === "connection") startRenameConnection();
    else if (activeNode.value.type === "table-vgroup") startRenameGroup();
  },
  { immediate: true },
);

function shouldMeasureLabelOverflow(): boolean {
  return shouldMeasureSidebarLabelOverflow({
    hasDetailTooltip: !!detailTooltip.value?.rows.length,
    isRenaming: isRenamingGroup.value || isRenamingSavedSql.value || isRenamingConnection.value,
    usesFullWidthLabel: usesFullWidthLabel.value,
    tooltipsDisabled: !settingsStore.editorSettings.sidebarShowTooltips,
  });
}

function finishRenameGroup() {
  // Guard against double invocation: pressing Enter sets isRenamingGroup=false
  // and unmounts the input, which then fires @blur -> finishRenameGroup again.
  // The first call can rebuild the tree and recycle activeNode.value onto a different
  // group, so a second run would act on the wrong group and cascade across
  // groups (issue #681).
  if (!isRenamingGroup.value) return;
  isRenamingGroup.value = false;
  const target = renameTargetNode.value ?? activeNode.value;
  renameTargetNode.value = null;
  const trimmed = renameInput.value.trim();
  // An empty name cancels the rename and keeps the group as-is — never delete
  // here. Deleting a group is done explicitly via the context menu (issue #681).
  if (!trimmed || trimmed === target.label) {
    restoreRowFocus();
    return;
  }
  if (target.type === "table-vgroup" && target.vgroupId) {
    connectionStore.renameTableVGroup(target, target.vgroupId, trimmed);
    restoreRowFocus();
    return;
  }
  connectionStore.renameConnectionGroup(target.id, trimmed);
  restoreRowFocus();
}

async function finishRenameSavedSql() {
  if (!isRenamingSavedSql.value) return;
  isRenamingSavedSql.value = false;
  const fileId = activeNode.value.savedSqlId;
  const trimmed = renameInput.value.trim();
  if (!fileId || !trimmed || ensureSqlExtension(trimmed) === activeNode.value.label) {
    restoreRowFocus();
    return;
  }
  try {
    const savedSqlStore = useSavedSqlStore();
    await savedSqlStore.renameFile(fileId, ensureSqlExtension(trimmed));
  } catch (e: any) {
    toast(t("savedSql.renameFailed", { message: savedSqlErrorMessage(e, t) }), 5000);
  }
  restoreRowFocus();
}

async function finishRenameConnection() {
  if (!isRenamingConnection.value) return;
  isRenamingConnection.value = false;
  const connectionId = activeNode.value.connectionId;
  const trimmed = renameInput.value.trim();
  if (!connectionId || !trimmed || trimmed === activeNode.value.label) {
    restoreRowFocus();
    return;
  }
  try {
    await connectionStore.renameConnection(connectionId, trimmed);
  } catch (e: any) {
    toast(t("connection.saveFailed", { message: e?.message || String(e) }), 5000);
  }
  restoreRowFocus();
}

function finishRename() {
  if (isRenamingConnection.value) void finishRenameConnection();
  else if (isRenamingSavedSql.value) void finishRenameSavedSql();
  else finishRenameGroup();
}

function cancelRename() {
  isRenamingGroup.value = false;
  isRenamingSavedSql.value = false;
  isRenamingConnection.value = false;
  restoreRowFocus();
}

const PINNED_TREE_NODE_DRAG_TYPE = "__pinned-tree-node__";

function pinnedSortKey(): string {
  return treeNodePinKey(activeNode.value);
}

function canDragPinnedOrder(): boolean {
  return isPinned.value && activeNode.value.type !== "oracle-db-links" && !(isNodeDefaultDatabase.value && settingsStore.editorSettings.sidebarPinDefaultDatabase) && !props.reorderDisabled;
}

const {
  state: dragState,
  startDrag,
  updateTarget,
  clearTarget,
  consumeSuppressedClick: consumeSuppressedDragClick,
} = useDragSort((draggedId, targetId, position) => {
  if (dragState.draggedType === PINNED_TREE_NODE_DRAG_TYPE) {
    connectionStore.reorderPinnedTreeNodes(draggedId, targetId, position);
    return;
  }

  if (dragState.draggedType === "table-vgroup") {
    const draggedGroupId = tableVGroupIdFromNodeId(draggedId);
    const targetGroupId = tableVGroupIdFromNodeId(targetId);
    // 落点回调是模块级单例，activeNode 未必是同容器的落点行，须用 targetId 现查。
    const targetNode = findTreeNodeById(connectionStore.treeNodes, targetId);
    const sourceNode = findTreeNodeById(connectionStore.treeNodes, draggedId);
    // Database folders are menu-managed for now; never let table-folder drag alter them.
    if (sourceNode?.vgroupKind === "databases" || targetNode?.vgroupKind === "databases") return;
    if (draggedGroupId && targetGroupId && targetNode) connectionStore.reorderTableVGroupEntry(targetNode, draggedGroupId, targetGroupId, position);
    return;
  }

  // 分组行只在拖动分组自身时才是合法落点：否则 targetId 不在侧边栏布局里，
  // reorderSidebarEntries 找不到目标会把连接追加到根列表末尾。
  if (tableVGroupIdFromNodeId(targetId)) return;

  // If the grabbed row is part of a multi-selection, move all selected rows
  // together; otherwise just the grabbed one (issue #681).
  const selected = connectionStore.selectedTreeNodeIds;
  const draggedIds = selected.length > 1 && selected.includes(draggedId) ? [...selected] : [draggedId];
  connectionStore.reorderSidebarEntries(draggedIds, targetId, position, { preserveSameGroupOrder: props.moveToGroupOnly });
});

const canReorderTreeNode = computed(() => {
  if (props.reorderDisabled) return false;
  return activeNode.value.type === "connection" || activeNode.value.type === "connection-group" || activeNode.value.type === "table-vgroup";
});

function isPinnedOrderDrag(): boolean {
  return dragState.active && dragState.draggedType === PINNED_TREE_NODE_DRAG_TYPE;
}

const dragVisual = computed(() => {
  const targetId = isPinnedOrderDrag() ? pinnedSortKey() : activeNode.value.id;
  const isDropTarget = isPinnedOrderDrag() ? connectionStore.isPinnedTreeNodeReorderTarget(pinnedSortKey()) : activeNode.value.type === "connection" || activeNode.value.type === "connection-group" || activeNode.value.type === "table-vgroup";

  return {
    isDropTarget,
    showBefore: dragState.active && dragState.targetId === targetId && dragState.dropPosition === "before",
    showAfter: dragState.active && dragState.targetId === targetId && dragState.dropPosition === "after",
    showInside: !isPinnedOrderDrag() && dragState.active && dragState.targetId === targetId && dragState.dropPosition === "inside",
    dragging: dragState.active && dragState.draggedId === targetId,
  };
});

function startPinnedOrderDrag(event: MouseEvent) {
  if (!isPrimaryDragStartEvent(event) || hasDragBlockingModifier(event) || !canDragPinnedOrder()) return;
  const draggedKey = pinnedSortKey();
  connectionStore.beginPinnedTreeNodeReorder(draggedKey);
  startDrag(event, draggedKey, PINNED_TREE_NODE_DRAG_TYPE, {
    autoScroll: true,
    scrollContainer: rowRef.value?.closest<HTMLElement>(".connection-tree-scroller") ?? null,
    onEnd: connectionStore.endPinnedTreeNodeReorder,
  });
}

function updateTreeDragTarget(event: MouseEvent) {
  if (!dragState.active || !dragVisual.value.isDropTarget) return;
  if (isPinnedOrderDrag()) {
    updateTarget(event, pinnedSortKey(), PINNED_TREE_NODE_DRAG_TYPE);
    return;
  }
  if (activeNode.value.vgroupKind === "databases") return;
  updateTarget(event, activeNode.value.id, activeNode.value.type);
  // While the list is display-sorted, the underlying manual order used for
  // before/after positioning is invisible, so only moving into a different
  // group (a display-order-independent operation) is a coherent drop.
  if (props.moveToGroupOnly && dragState.dropPosition !== "inside") {
    clearTarget(activeNode.value.id);
  }
}

function clearTreeDragTarget() {
  clearTarget(isPinnedOrderDrag() ? pinnedSortKey() : activeNode.value.id);
}

const canDragTableReference = computed(() => {
  if (props.referenceDragDisabled || !activeNode.value.connectionId) return false;
  if (isDatabaseVGroupMember(activeNode.value)) return true;
  if (activeNode.value.type === "schema") return isDraggableSchemaName(activeNode.value.schema);
  if (activeNode.value.database == null) return false;
  if (activeNode.value.type === "table" || activeNode.value.type === "view" || activeNode.value.type === "materialized_view") return true;
  return activeNode.value.type === "column" && !!activeNode.value.tableName;
});

let pendingTableReferenceDrag: {
  payload: QueryEditorTableReferencePayload;
  startX: number;
  startY: number;
} | null = null;

let draggingTableReferencePayload: QueryEditorTableReferencePayload | null = null;
let databaseDragSource: TreeNode | null = null;

let referenceDragFeedback: TableReferenceDragFeedback | null = null;

let suppressNextTableReferenceClick = false;

function selectedTreeNodesInVisibleOrder(): TreeNode[] {
  return orderSelectedTreeNodes(visibleTreeNodes(), connectionStore.selectedTreeNodeIds);
}

function tableReferenceDragLabel(payload: QueryEditorTableReferencePayload): string {
  if (payload.referenceType === "database") return databaseDragSource?.label || payload.database;
  if (payload.referenceType === "schema") return payload.schema || payload.database;
  if (payload.referenceType === "column") {
    const names = payload.columnNames?.length ? payload.columnNames : payload.columnName ? [payload.columnName] : [];
    if (names.length <= 3) return names.join(", ");
    return t("grid.columnDragChipMany", { names: names.slice(0, 2).join(", "), count: names.length });
  }
  const tableNames = payload.tableReferences?.map((entry) => entry.tableName) ?? (payload.tableName ? [payload.tableName] : []);
  if (tableNames.length <= 3) return tableNames.join(", ");
  if (tableNames.length > 1) return t("grid.columnDragChipMany", { names: tableNames.slice(0, 2).join(", "), count: tableNames.length });
  return payload.tableName || payload.database;
}

function tableReferenceDragPayload(): QueryEditorTableReferencePayload | null {
  if (!canDragTableReference.value) return null;
  const selectedNodes = selectedTreeNodesInVisibleOrder();
  const tableCopyOptions = {
    tableNameSeparator: settingsStore.editorSettings.sidebarCopyTableNameSeparator,
    includeTableSchema: settingsStore.editorSettings.sidebarCopyTableNameIncludeSchema,
    databaseType: currentDatabaseType(),
    driverProfile: currentDriverProfile(),
  };
  if (isDatabaseVGroupMember(activeNode.value)) {
    return createTableReferencePayload({
      connectionId: activeNode.value.connectionId,
      database: activeNode.value.database,
      referenceType: "database",
      databaseType: currentDatabaseType(),
      driverProfile: currentDriverProfile(),
    });
  }
  if (activeNode.value.type === "schema") {
    const schemaName = activeNode.value.schema;
    if (!isDraggableSchemaName(schemaName)) return null;
    return createTableReferencePayload({
      connectionId: activeNode.value.connectionId,
      database: activeNode.value.database ?? schemaName,
      schema: schemaName,
      referenceType: "schema",
      databaseType: currentDatabaseType(),
      driverProfile: currentDriverProfile(),
    });
  }
  if (activeNode.value.type === "column") {
    const columnNames = resolveSidebarColumnDragNames(activeNode.value, selectedNodes);
    if (!activeNode.value.connectionId || activeNode.value.database == null || columnNames.length === 0) return null;
    return createColumnReferencePayload({
      connectionId: activeNode.value.connectionId,
      database: activeNode.value.database,
      schema: activeNode.value.schema,
      columnNames,
      databaseType: currentDatabaseType(),
      columnNameSeparator: settingsStore.editorSettings.sidebarCopyTableNameSeparator,
    });
  }
  const tableTargets = resolveSidebarTableCopyTargets(activeNode.value, selectedNodes);
  if (tableTargets.length > 1) {
    return createMultiTableReferencePayload({
      connectionId: activeNode.value.connectionId,
      database: activeNode.value.database,
      tableReferences: tableTargets.map((target: SidebarTableCopyTarget) => ({ schema: target.schema, tableName: target.label })),
      ...tableCopyOptions,
    });
  }
  const payload = createTableReferencePayload({
    connectionId: activeNode.value.connectionId,
    database: activeNode.value.database,
    schema: activeNode.value.schema,
    tableName: activeNode.value.label,
    databaseType: currentDatabaseType(),
    driverProfile: currentDriverProfile(),
  });
  if (payload && tableCopyOptions.includeTableSchema) {
    payload.includeTableSchema = true;
    payload.tableNameSeparator = tableCopyOptions.tableNameSeparator;
  }
  return payload;
}

function startTableReferenceDrag(payload: QueryEditorTableReferencePayload) {
  draggingTableReferencePayload = payload;
  databaseDragSource = isDatabaseVGroupMember(activeNode.value) ? { ...activeNode.value } : null;
  // 分组成员名单按可分组行类型收集（表/视图/物化视图/过程/函数/触发器/序列等）；
  // 无匹配容器的行由 scope 解析兜底拒绝，不会产生隐形脏数据。
  vgroupDragTableNames = selectedTableVGroupMoveTargets(activeNode.value, selectedTreeNodesInVisibleOrder())
    .filter((node) => isTableVGroupGroupableRowType(node.type))
    .map((node) => node.label);
  setActiveTableReferencePayload(payload);
  document.getSelection()?.removeAllRanges();
  referenceDragFeedback = beginTableReferenceDragFeedback(tableReferenceDragLabel(payload));
}

function finishTableReferenceDrag() {
  clearActiveTableReferencePayload(draggingTableReferencePayload);
  pendingTableReferenceDrag = null;
  draggingTableReferencePayload = null;
  databaseDragSource = null;
  vgroupDragTableNames = [];
  setTableVGroupDropTargetNodeId(null);
  referenceDragFeedback?.end();
  referenceDragFeedback = null;
  window.dispatchEvent(createTableReferenceDragEndEvent());
  document.removeEventListener("mousemove", onTableReferenceMouseMove, true);
  document.removeEventListener("mouseup", onTableReferenceMouseUp, true);
  document.removeEventListener("keydown", onTableReferenceDragKeydown, true);
  document.removeEventListener("pointercancel", onTableReferenceDragCancel, true);
  document.removeEventListener("contextmenu", onTableReferenceDragCancel, true);
  window.removeEventListener("blur", onTableReferenceDragCancel);
}

function onTableReferenceDragCancel() {
  finishTableReferenceDrag();
}

function onTableReferenceDragKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  suppressNextTableReferenceClick = !!draggingTableReferencePayload;
  finishTableReferenceDrag();
}

/** 本次拖拽要移动进分组的表名（拖拽开始时按选中区解析，见 startTableReferenceDrag）。 */
let vgroupDragTableNames: string[] = [];

function tableVGroupDropTargetFor(payload: QueryEditorTableReferencePayload, event: MouseEvent) {
  if (!vgroupDragTableNames.length) return null;
  // 拖拽源是树行（多选同类型），落点解析按行类别过滤跨类别容器。
  return resolveTableVGroupDropTarget(event.clientX, event.clientY, connectionStore.treeNodes, { ...payload, objectType: activeNode.value.type });
}

function onTableReferenceMouseMove(event: MouseEvent) {
  if (!pendingTableReferenceDrag && !draggingTableReferencePayload) return;
  if (!isPrimaryDragButtonHeld(event)) {
    finishTableReferenceDrag();
    return;
  }
  if (pendingTableReferenceDrag && !draggingTableReferencePayload) {
    if (!hasExceededTreeNodeDragThreshold(pendingTableReferenceDrag.startX, pendingTableReferenceDrag.startY, event.clientX, event.clientY)) return;
    startTableReferenceDrag(pendingTableReferenceDrag.payload);
  }
  if (draggingTableReferencePayload) {
    event.preventDefault();
    document.getSelection()?.removeAllRanges();
    referenceDragFeedback?.update(event.clientX, event.clientY);
    const databaseTarget = databaseDragSource ? resolveDatabaseVGroupDropTarget(event.clientX, event.clientY, connectionStore.treeNodes, databaseDragSource, connectionStore.tableVGroupLayouts) : null;
    const dropTarget = databaseDragSource ? databaseTarget : tableVGroupDropTargetFor(draggingTableReferencePayload, event);
    setTableVGroupDropTargetNodeId(dropTarget?.node.id ?? null, databaseTarget?.position ?? "inside");
    // 仅查询编辑器消费 hover 光标线事件；AI 面板不监听。命中判定含覆盖层拦截时的几何回退。
    if (isOverSqlEditorTarget(event.clientX, event.clientY)) {
      window.dispatchEvent(createTableReferenceHoverEvent({ clientX: event.clientX, clientY: event.clientY }));
    }
  }
}

function onTableReferenceMouseUp(event: MouseEvent) {
  if (event.button !== 0) return;
  const payload = draggingTableReferencePayload;
  if (payload) {
    suppressNextTableReferenceClick = true;
    const databaseTarget = databaseDragSource ? resolveDatabaseVGroupDropTarget(event.clientX, event.clientY, connectionStore.treeNodes, databaseDragSource, connectionStore.tableVGroupLayouts) : null;
    const dropTarget = databaseDragSource ? null : tableVGroupDropTargetFor(payload, event);
    if (databaseTarget && databaseDragSource) {
      connectionStore.moveTableToVGroup(databaseTarget.scope, databaseDragSource.database!, databaseTarget.groupId, databaseDragSource.type, { target: databaseTarget.node, position: databaseTarget.position });
    } else if (dropTarget) {
      for (const tableName of vgroupDragTableNames) connectionStore.moveTableToVGroup(dropTarget.node, tableName, dropTarget.groupId, activeNode.value.type);
    } else {
      const target = document.elementFromPoint(event.clientX, event.clientY);
      if ((!databaseDragSource || databaseDragSource.type === "database") && target instanceof Element && target.closest(`[data-query-editor-root], ${AI_ASSISTANT_TABLE_DROP_ROOT_SELECTOR}`)) {
        window.dispatchEvent(
          createTableReferenceDropEvent({
            payload,
            clientX: event.clientX,
            clientY: event.clientY,
          }),
        );
      }
    }
  }
  finishTableReferenceDrag();
}

function startTableReferenceMouseDrag(event: MouseEvent) {
  if (!isPrimaryDragStartEvent(event) || hasDragBlockingModifier(event)) return;
  const payload = tableReferenceDragPayload();
  if (!payload) return;
  event.preventDefault();
  document.getSelection()?.removeAllRanges();
  pendingTableReferenceDrag = { payload, startX: event.clientX, startY: event.clientY };
  document.addEventListener("mousemove", onTableReferenceMouseMove, true);
  document.addEventListener("mouseup", onTableReferenceMouseUp, true);
  document.addEventListener("keydown", onTableReferenceDragKeydown, true);
  document.addEventListener("pointercancel", onTableReferenceDragCancel, true);
  document.addEventListener("contextmenu", onTableReferenceDragCancel, true);
  window.addEventListener("blur", onTableReferenceDragCancel);
}

function onRowMouseDown(event: MouseEvent) {
  suppressNextTableReferenceClick = false;
  if (!isPrimaryDragStartEvent(event) || hasDragBlockingModifier(event) || isInteractiveDragExclusionTarget(event.target)) return;
  if (canReorderTreeNode.value) {
    if (activeNode.value.vgroupKind === "databases") return;
    startDrag(event, activeNode.value.id, activeNode.value.type);
  } else if (canDragTableReference.value) {
    startTableReferenceMouseDrag(event);
  }
}

watch(
  () => props.node,
  (node, previousNode) => {
    activeNode.value = node;
    if (node.id === previousNode.id) return;
    // Virtual rows are recycled; transient DOM and pointer state must not leak
    // from the previously rendered node into the new row.
    isRenamingGroup.value = false;
    isRenamingSavedSql.value = false;
    isRenamingConnection.value = false;
    renameInput.value = "";
    labelOverflowing.value = false;
    suppressNextTableReferenceClick = false;
    handleMouseLeave();
    finishTableReferenceDrag();
  },
  { flush: "sync" },
);

onBeforeUnmount(() => {
  stopPasteHandlerRegistration();
  handleMouseLeave();
  trailingCommentResizeObserver?.disconnect();
  cancelTrailingCommentMeasure();
  finishTableReferenceDrag();
});

function onToggleClick() {
  selectSingleTreeNode(props.node);
  rowRef.value?.focus({ preventScroll: true });
  treeRuntime.toggleNode(props.node);
}

function onToggleMouseDown(event: MouseEvent) {
  if (event.button !== 0) return;
  selectSingleTreeNode(props.node);
  rowRef.value?.focus({ preventScroll: true });
}

function onClick(event: MouseEvent) {
  if (suppressNextTableReferenceClick || consumeSuppressedDragClick()) {
    suppressNextTableReferenceClick = false;
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  // The tree container clears selection on blank-area clicks, so row clicks
  // must remain isolated while the tree-level runtime performs the action.
  event.stopPropagation();
  const openMode = dataTabOpenModeFromTreeClick(props.node.type, event, settingsStore.editorSettings.shortcuts.openDataInNewTab);
  if (openMode === "new-tab") {
    event.preventDefault();
    if (event.detail > 1) return;
    selectSingleTreeNode(props.node);
    rowRef.value?.focus({ preventScroll: true });
    treeRuntime.openDataInNewTab(props.node);
    return;
  }
  if (event.shiftKey) {
    selectTreeNodeRange(props.node);
    rowRef.value?.focus({ preventScroll: true });
    return;
  }
  if (event.metaKey || event.ctrlKey) {
    toggleTreeNodeSelection(props.node);
    rowRef.value?.focus({ preventScroll: true });
    return;
  }
  selectSingleTreeNode(props.node);
  rowRef.value?.focus({ preventScroll: true });
  if (isUnavailableSqlServerDatabase(props.node)) return;
  if (settingsStore.editorSettings.tabGroupFollowsSidebar && props.node.type === "connection" && props.node.connectionId && event.detail > 0 && !event.altKey) {
    window.dispatchEvent(new CustomEvent(QUERY_TAB_GROUP_SELECT_EVENT, { detail: props.node.connectionId }));
  }
  const tableClickNavigation = event.detail > 0 && props.node.type === "table" && sidebarTablePointerClickPolicy(settingsStore.editorSettings.sidebarTableDoubleClickAction) !== "default";
  if (!tableClickNavigation && !shouldActivateTreeNodeOnSingleClick(props.node.type, settingsStore.editorSettings.sidebarActivation) && props.node.type !== "load-more") return;
  if (props.node.type === "oracle-db-link") {
    sidebarTreeContext?.openOracleDatabaseLinks?.(props.node);
    return;
  }
  if (tableClickNavigation) {
    treeRuntime.handleRowClick(props.node, event.detail, true);
    return;
  }
  treeRuntime.handleRowClick(props.node, event.detail);
}

function onDoubleClick(event: MouseEvent) {
  if (isUnavailableSqlServerDatabase(props.node)) return;
  if (props.node.type === "table" && sidebarTablePointerClickPolicy(settingsStore.editorSettings.sidebarTableDoubleClickAction) !== "default" && (event.shiftKey || event.ctrlKey || event.metaKey)) return;
  if (props.node.type === "oracle-db-link" || props.node.type === "oracle-db-links") {
    sidebarTreeContext?.openOracleDatabaseLinks?.(props.node);
    return;
  }
  treeRuntime.handleRowDoubleClick(props.node, event);
}

function onTreeItemContextMenu(event: MouseEvent) {
  if (!connectionStore.selectedTreeNodeIds.includes(props.node.id)) selectSingleTreeNode(props.node);
  else connectionStore.selectedTreeNodeId = props.node.id;
  rowRef.value?.focus({ preventScroll: true });
  emit("context-menu", event, props.node);
}

function onKeydown(event: KeyboardEvent) {
  if ((event.key === "Enter" || event.key === "ArrowRight") && isUnavailableSqlServerDatabase(props.node)) return;
  if ((props.node.type === "oracle-db-link" || props.node.type === "oracle-db-links") && event.key === "Enter") {
    event.preventDefault();
    sidebarTreeContext?.openOracleDatabaseLinks?.(props.node);
    return;
  }
  const row = rowRef.value;
  if (row && event.target === row && !event.ctrlKey && !event.metaKey && !event.altKey && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
    event.preventDefault();
    event.stopPropagation();
    const bounds = row.getBoundingClientRect();
    onTreeItemContextMenu(new MouseEvent("contextmenu", { clientX: bounds.left + 16, clientY: bounds.bottom }));
    return;
  }
  treeRuntime.handleRowKeydown(props.node, event);
}
</script>

<template>
  <div v-if="node.type === 'table-search-control'" data-sidebar-table-search-control class="tree-table-search-control" :class="isCompactSidebar ? 'h-6 py-0' : 'h-7 py-0.5'" :style="tableSearchStyle" @click.stop @dblclick.stop @mousedown.stop @keydown="onTableSearchControlKeydown">
    <!-- Keep indentation inside the viewport-sized content so trailing controls fit. -->
    <div class="tree-table-search-control__content flex w-full min-w-0 items-center gap-1.5 pr-2" :style="{ paddingLeft }">
      <div class="relative min-w-0 flex-1">
        <Search class="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground" />
        <Input
          :model-value="tableSearchValue"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          class="w-full rounded border pl-7 pr-6 text-xs shadow-none focus-visible:ring-1 dark:selection:bg-foreground dark:selection:text-background"
          :class="isCompactSidebar ? 'h-5' : 'h-6'"
          :style="{ backgroundColor: 'var(--tree-table-search-input-bg)', borderColor: 'var(--tree-table-search-border)' }"
          :placeholder="t(node.label)"
          :aria-label="t(node.label)"
          :data-sidebar-table-search-parent-id="tableSearchParentId"
          @update:model-value="updateTableSearchQuery"
        />
        <button
          v-if="tableSearchValue"
          type="button"
          class="absolute right-1.5 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
          :aria-label="t(node.indexSearchOnly ? 'sidebar.clearIndexSearch' : 'sidebar.clearTableSearch')"
          @click.stop="clearTableSearchQuery"
        >
          <X class="h-3 w-3" />
        </button>
      </div>
      <LightTooltip v-if="!node.indexSearchOnly" :text="t('sidebar.localTableSearchTooltip')" side="top" :delay="300">
        <Switch size="sm" :model-value="settingsStore.editorSettings.sidebarTableSearchLocal" :aria-label="t('sidebar.localTableSearch')" @update:model-value="updateTableSearchLocal(Boolean($event))" />
      </LightTooltip>
      <LightTooltip v-if="!node.indexSearchOnly && settingsStore.editorSettings.sidebarTableSearchLocal" :text="t('sidebar.refreshLocalTableSearchIndex')" side="top" :delay="300">
        <button type="button" class="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground" :aria-label="t('sidebar.refreshLocalTableSearchIndex')" @click.stop="refreshTableSearchIndex">
          <RefreshCw class="h-3 w-3" />
        </button>
      </LightTooltip>
    </div>
  </div>

  <div v-else-if="node.type === 'relational-scope'" class="flex h-full min-w-0 items-center gap-1 py-0.5 pr-2" :style="{ paddingLeft }" @click.stop @dblclick.stop @mousedown.stop @contextmenu.stop="onScopeContextMenu" @keydown.stop>
    <select
      class="h-6 w-full min-w-0 rounded border bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      :aria-label="node.label === 'schema' ? 'Schema' : t('common.database')"
      :value="JSON.stringify(node.relationalNavigationSelection)"
      @change="node.relationalNavigationContainer && connectionStore.setRelationalNavigationSelection(node.relationalNavigationContainer, JSON.parse(($event.target as HTMLSelectElement).value))"
      @keydown.shift.f10="onScopeContextMenu"
      @keydown.context-menu="onScopeContextMenu"
    >
      <option :value="JSON.stringify({ kind: 'all' })">{{ t("common.all") }}</option>
      <option v-for="(name, index) in node.relationalNavigationOptions" :key="name" :value="JSON.stringify({ kind: 'named', name })">{{ sidebarScopeOptionLabel(name || t("tree.defaultDatabase"), node.relationalNavigationRanges?.[index]) }}</option>
    </select>
    <DropdownMenu v-if="hasScopeActions" :open="scopeRenameMenuOpen" :modal="false" @update:open="setScopeRenameMenuOpen">
      <DropdownMenuTrigger as-child>
        <button type="button" class="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" :aria-label="t('common.more')" :title="t('common.more')">
          <Ellipsis class="size-4" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent class="w-auto max-w-64">
        <template v-for="(item, index) in scopeRenameMenu" :key="item.sidebarActionId ?? index">
          <DropdownMenuSeparator v-if="item.separator" />
          <DropdownMenuSub v-else-if="item.children?.length">
            <DropdownMenuSubTrigger>{{ item.label }}</DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent class="max-h-(--reka-dropdown-menu-content-available-height) max-w-64 overflow-y-auto">
                <DropdownMenuItem v-for="child in item.children" :key="child.label" class="break-all" @select="child.action?.()">{{ child.label }}</DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>
          <DropdownMenuItem v-else @select="item.action?.()">{{ item.label }}</DropdownMenuItem>
        </template>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>

  <div v-else @contextmenu="onTreeItemContextMenu">
    <LightTooltip :text="visibleLabel(node)" :disabled="isTooltipDisabled()" side="right" :side-offset="8" :delay="sidebarHoverTooltipDelayMs" :close-delay="30" :surface="detailTooltip ? 'popover' : 'foreground'">
      <div
        ref="rowRef"
        class="group flex cursor-default items-center gap-2 px-2 relative outline-none"
        style="contain: layout style"
        :class="[
          isCompactSidebar ? 'min-h-6 py-0.5' : 'min-h-7 py-1',
          rowWidthClass,
          {
            'group/sidebar-row': true,
            'opacity-50': dragVisual.dragging,
            'tree-item-connection-tint': connectionColor,
            'hover:bg-accent': node.type !== 'connection',
            'hover:bg-sidebar-accent': node.type === 'connection',
            'tree-item-active': selectionVisual.rowSelected,
            'tree-item-active--selection-set': selectionVisual.usesSelectionSetHighlight && selectionVisual.rowSelected,
            'tree-item-highlight': highlighted,
            'ring-1 ring-primary/50 bg-primary/5': dragVisual.showInside || (tableVGroupDropTargetNodeId === node.id && tableVGroupDropTargetPosition === 'inside'),
          },
        ]"
        :tabindex="selectionVisual.selected || selectionVisual.multiSelected ? 0 : -1"
        :data-node-id="node.id"
        :style="rowStyle"
        @click="onClick"
        @dblclick="onDoubleClick"
        @keydown="onKeydown"
        @mousedown="onRowMouseDown"
        @mousemove="updateTreeDragTarget"
        @mouseenter="handleMouseEnter"
        @mouseleave="
          clearTreeDragTarget();
          handleMouseLeave();
        "
      >
        <div v-if="dragVisual.showBefore || (tableVGroupDropTargetNodeId === node.id && tableVGroupDropTargetPosition === 'before')" class="tree-item-drop-indicator absolute right-2 top-0 h-0.5 bg-primary rounded-full pointer-events-none" :style="{ left: paddingLeft }" />
        <div v-if="dragVisual.showAfter || (tableVGroupDropTargetNodeId === node.id && tableVGroupDropTargetPosition === 'after')" class="tree-item-drop-indicator absolute right-2 bottom-0 h-0.5 bg-primary rounded-full pointer-events-none" :style="{ left: paddingLeft }" />
        <template v-if="canExpand">
          <button type="button" class="-m-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground" @mousedown.stop="onToggleMouseDown" @click.stop="onToggleClick">
            <Loader2 v-if="node.isLoading" class="w-3.5 h-3.5 animate-spin" />
            <ChevronDown v-else-if="node.isExpanded" class="w-3.5 h-3.5" />
            <ChevronRight v-else class="w-3.5 h-3.5" />
          </button>
        </template>
        <span v-else class="w-3.5 h-3.5 shrink-0" />
        <span class="relative flex shrink-0" :style="{ width: `${treeIconSize}px`, height: `${treeIconSize}px` }" :class="{ 'overflow-visible': node.valid === false || isDisabledTrigger }">
          <ConnectionBadgeIcon v-if="node.type === 'connection' && connectionIconStyle === 'badge'" :connection="iconConnection" :connected="isConnectionConnected" />
          <ConnectionIcon v-else-if="node.type === 'connection'" :connection="iconConnection" class="h-3.5 w-3.5 shrink-0" :class="node.connectionId && !isConnectionConnected ? 'saturate-50 opacity-70' : ''" />
          <Loader2 v-else-if="node.type === 'load-more' && node.isLoading" class="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
          <component v-else :is="getIconInfo(node)?.icon || Database" class="size-full shrink-0" :class="databaseOpenVisual.iconClass" />
          <CircleX v-if="node.valid === false" data-invalid-object-indicator="true" class="pointer-events-none absolute -right-1 -bottom-1 h-2.5 w-2.5 rounded-full bg-background text-destructive stroke-[3]" aria-hidden="true" />
          <span
            v-if="isDisabledTrigger"
            data-disabled-trigger-indicator="true"
            class="absolute -bottom-1 h-2.5 w-2.5 rounded-full bg-background text-muted-foreground"
            :class="node.valid === false ? '-left-1' : '-right-1'"
            role="img"
            :aria-label="t('objects.disabled')"
            :title="t('objects.disabled')"
          >
            <Ban class="h-2.5 w-2.5 stroke-[3]" aria-hidden="true" />
          </span>
        </span>
        <div ref="trailingCommentLayoutRef" :class="[hasTrailingMetadata() ? (usesFullWidthLabel ? 'flex min-w-max flex-1 items-center' : 'flex flex-1 min-w-0 items-center') : 'contents', { 'overflow-hidden': !usesFullWidthLabel && navigationSettings.sidebarObjectInfoMode === 'comment-and-size' }]">
          <div
            ref="trailingCommentLeadingRef"
            :class="
              trailingComment
                ? usesFullWidthLabel
                  ? 'flex min-w-0 shrink-0 items-center gap-2'
                  : isConnectionRow
                    ? 'flex max-w-full min-w-0 shrink items-center gap-2'
                    : 'flex max-w-full min-w-0 shrink-0 items-center gap-2'
                : formattedObjectStorage()
                  ? 'flex min-w-0 flex-1 items-center gap-2'
                  : 'contents'
            "
            :style="alignedCommentLeadingStyle()"
          >
            <input
              v-if="isRenamingGroup || isRenamingSavedSql || isRenamingConnection"
              ref="renameInputRef"
              v-model="renameInput"
              class="min-w-0 flex-1 truncate bg-transparent border border-primary/50 rounded px-1 outline-none"
              @blur="finishRename"
              @keydown.enter.prevent="finishRename"
              @keydown.escape.prevent="cancelRename"
              @mousedown.stop
              @click.stop
            />
            <span
              v-else
              ref="labelRef"
              :class="[
                labelWidthClass,
                {
                  'flex-1': isConnectionRow && !groupConnectionCountLabel && !trailingComment && !connectionEndpointText,
                  'tree-connection-label': node.type === 'connection' || node.type === 'connection-group',
                  'tree-object-label': node.type !== 'connection' && node.type !== 'connection-group',
                  'font-semibold': isLoginUserNode(),
                },
              ]"
              ><template v-if="labelHighlightSegments(node)"
                ><template v-for="(segment, index) in labelHighlightSegments(node)" :key="index"
                  ><mark v-if="segment.matched" class="sidebar-search-highlight">{{ segment.text }}</mark
                  ><template v-else>{{ segment.text }}</template></template
                ><template v-if="node.valid === false"> · INVALID</template></template
              ><template v-else>{{ visibleLabel(node) }}</template></span
            >
            <span
              v-if="groupConnectionCountLabel && !isRenamingGroup"
              data-sidebar-group-connection-count
              class="shrink-0 border-s border-border ps-2 text-[0.9em] leading-none text-muted-foreground tabular-nums"
              :title="t('connectionGroup.connectionCount', { connected: groupConnectionCounts.connected, total: groupConnectionCounts.total })"
            >
              {{ groupConnectionCountLabel }}
            </span>
            <span v-if="connectionEndpointText && !isRenamingConnection" class="sidebar-connection-endpoint flex-1 min-w-0 truncate" :class="{ 'shrink-0 whitespace-nowrap': usesFullWidthLabel }" :title="connectionEndpointText">{{ connectionEndpointText }}</span>
            <span
              v-if="databaseStatusText(node)"
              data-sqlserver-database-status
              class="max-w-[55%] shrink-0 truncate rounded px-1 text-[10px] leading-4"
              :class="isUnavailableSqlServerDatabase(node) || node.sqlServerStatus?.state === 5 ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300' : 'bg-muted/50 text-muted-foreground'"
              :title="`${node.label} (${databaseStatusText(node)})`"
            >
              {{ databaseStatusText(node) }}
            </span>
            <span
              v-if="node.type === 'column' && node.meta"
              class="shrink-0 rounded px-1 text-[10px] leading-4"
              :class="(node.meta as ColumnInfo).is_nullable ? 'text-muted-foreground bg-muted/50' : 'text-amber-700 bg-amber-500/10 dark:text-amber-300'"
              :title="t((node.meta as ColumnInfo).is_nullable ? 'structureEditor.nullable' : 'structureEditor.notNull')"
            >
              {{ t((node.meta as ColumnInfo).is_nullable ? "structureEditor.nullable" : "structureEditor.notNull") }}
            </span>
            <button v-if="node.type === 'oracle-db-links'" class="ml-auto rounded p-0.5 text-muted-foreground hover:bg-muted" :aria-label="t('databaseLinks.manage')" :title="t('databaseLinks.manage')" @click.stop="sidebarTreeContext?.openOracleDatabaseLinks?.(node)" @dblclick.stop>
              <TableProperties class="h-3.5 w-3.5" />
            </button>
            <span v-if="scopedDirectoryBadge" class="shrink-0 text-[10px] text-muted-foreground" :title="node.oracleNavigationStatus?.reason">{{ scopedDirectoryBadge }}</span>
            <span v-if="treeNodeSecondaryValue(node)" class="flex min-w-0 items-center gap-1 text-xs text-muted-foreground" :class="usesFullWidthLabel ? 'shrink-0' : 'max-w-[55%] shrink'" :title="node.type === 'elasticsearch-index' ? undefined : treeNodeSecondaryValue(node)">
              <Link2 v-if="node.type === 'elasticsearch-index'" class="h-3 w-3 shrink-0 text-sky-400" />
              <span class="min-w-0 truncate"
                ><template v-if="secondaryHighlightSegments(node, treeNodeSecondaryValue(node))"
                  ><template v-for="(segment, index) in secondaryHighlightSegments(node, treeNodeSecondaryValue(node))" :key="index"
                    ><mark v-if="segment.matched" class="sidebar-search-highlight">{{ segment.text }}</mark
                    ><template v-else>{{ segment.text }}</template></template
                  ></template
                ><template v-else>{{ treeNodeSecondaryValue(node) }}</template></span
              >
            </span>
            <button
              v-if="canDragPinnedOrder()"
              type="button"
              class="flex h-4 w-4 shrink-0 cursor-grab items-center justify-center rounded-sm text-primary hover:bg-primary/10 active:cursor-grabbing"
              :aria-label="t('contextMenu.reorderPinned')"
              :title="t('contextMenu.reorderPinned')"
              @mousedown.stop="startPinnedOrderDrag"
              @click.stop.prevent
              @dblclick.stop.prevent
            >
              <Pin class="h-3 w-3 fill-current" aria-hidden="true" />
            </button>
            <Pin v-else-if="isPinned" class="h-3 w-3 shrink-0 fill-current text-primary" aria-hidden="true" />
            <ProductionContextBadge v-if="showProductionBadge && !showProductionRowMarker && node.type !== 'connection'" compact />
            <span v-if="oracleNavigationAuxiliaryText(node, t) !== undefined" class="text-muted-foreground text-[10px] shrink-0" :title="node.oracleNavigationStatus?.reason">{{ oracleNavigationAuxiliaryText(node, t) }}</span>
            <span
              v-if="
                oracleNavigationAuxiliaryText(node, t) === undefined &&
                (node.type === 'group-tables' ||
                  node.type === 'group-dolt-system-tables' ||
                  node.type === 'group-views' ||
                  node.type === 'group-materialized-views' ||
                  node.type === 'group-procedures' ||
                  node.type === 'group-functions' ||
                  node.type === 'group-internal-functions' ||
                  node.type === 'group-udf-functions' ||
                  node.type === 'group-columns' ||
                  node.type === 'group-indexes' ||
                  node.type === 'group-database-indexes' ||
                  node.type === 'group-fkeys' ||
                  node.type === 'group-triggers' ||
                  node.type === 'group-events' ||
                  node.type === 'group-constraints' ||
                  node.type === 'group-table-partitions' ||
                  node.type === 'group-table-subpartitions' ||
                  node.type === 'group-sequences' ||
                  node.type === 'group-synonyms' ||
                  node.type === 'group-jobs' ||
                  node.type === 'group-packages' ||
                  node.type === 'group-package-bodies' ||
                  node.type === 'group-types' ||
                  node.type === 'group-partitions' ||
                  node.type === 'type-attributes' ||
                  node.type === 'type-methods')
              "
              class="text-muted-foreground text-[10px] shrink-0"
              >{{ sidebarTreeObjectCountText(node) }}<span v-if="hasActiveObjectNameFilter(node)"> · {{ t("tree.tableNameFilterActive") }}</span></span
            >
            <Badge v-if="isNodeDefaultDatabase" variant="secondary" class="h-4 px-1.5 text-[10px]">
              {{ t("editor.defaultDatabase") }}
            </Badge>
            <Badge v-if="isNodeDefaultSchema()" variant="secondary" class="h-4 px-1.5 text-[10px]">
              {{ t("editor.defaultSchema") }}
            </Badge>
          </div>
          <span v-if="trailingComment && !isRightAlignedComment()" class="sidebar-object-comment ml-4 min-w-0 flex-1 truncate text-left" :class="{ 'sidebar-object-comment--windows': useWindowsSidebarCommentFont, 'sidebar-object-comment--horizontal': usesFullWidthLabel }"
            ><template v-if="commentHighlightSegments(node, trailingComment)"
              ><template v-for="(segment, index) in commentHighlightSegments(node, trailingComment)" :key="index"
                ><mark v-if="segment.matched" class="sidebar-search-highlight">{{ segment.text }}</mark
                ><template v-else>{{ segment.text }}</template></template
              ></template
            ><template v-else>{{ trailingComment }}</template></span
          >
          <span v-if="isRightAlignedComment() && trailingCommentMaxWidth > 0" class="min-w-0 flex-1" aria-hidden="true" />
          <span
            v-if="isRightAlignedComment() && trailingCommentMaxWidth > 0"
            class="sidebar-object-comment sidebar-object-comment--right min-w-0 shrink-0 truncate text-left"
            :class="{ 'sidebar-object-comment--windows': useWindowsSidebarCommentFont }"
            :style="{ marginLeft: `${trailingCommentGapPx}px`, maxWidth: `${trailingCommentMaxWidth}px` }"
            ><template v-if="commentHighlightSegments(node, trailingComment)"
              ><template v-for="(segment, index) in commentHighlightSegments(node, trailingComment)" :key="index"
                ><mark v-if="segment.matched" class="sidebar-search-highlight">{{ segment.text }}</mark
                ><template v-else>{{ segment.text }}</template></template
              ></template
            ><template v-else>{{ trailingComment }}</template></span
          >
        </div>
        <span v-if="node.type === 'connection' && node.connectionId && connectionStore.connectedIds.has(node.connectionId)" class="w-1.5 h-1.5 rounded-full bg-green-500 shrink-0" />
        <span v-if="databaseOpenVisual.showsIndicator" class="w-1.5 h-1.5 rounded-full bg-green-500 shrink-0" />
        <ProductionContextBadge v-if="showProductionBadge && !showProductionRowMarker && node.type === 'connection'" class="ml-auto shrink-0" compact />
        <ReadOnlySessionControl v-if="isConnectionReadonly && activeNode.connectionId" :connection-id="activeNode.connectionId" compact />
        <ConnectionErrorIndicator v-if="node.type === 'connection'" :connection-id="node.connectionId" trigger-class="h-4 w-4" />
        <span v-if="formattedObjectStorage()" class="ml-auto shrink-0 text-right text-xs tabular-nums text-muted-foreground">{{ formattedObjectStorage() }}</span>
        <span v-if="showProductionRowMarker" class="flex w-4 shrink-0 items-center justify-center" :class="{ 'ml-auto': !formattedObjectStorage() }">
          <ProductionContextBadge marker />
        </span>
        <button
          v-if="isConnecting"
          type="button"
          class="ml-auto flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary/45 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          :aria-label="t('connection.cancelConnecting')"
          :title="t('connection.cancelConnecting')"
          @mousedown.stop
          @click.stop="cancelConnectionAttempt"
        >
          <X class="h-3 w-3" />
        </button>
        <button
          v-if="node.type === 'connection'"
          type="button"
          class="flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground/55 opacity-0 transition-colors transition-opacity hover:bg-secondary/45 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/sidebar-row:opacity-100"
          :class="[{ 'opacity-100': isConnectionSelectionChecked || isConnectionMultiSelectActive() }, isConnecting ? '' : 'ml-auto']"
          :aria-label="isConnectionSelectionChecked ? t('connectionGroup.deselectConnection') : t('connectionGroup.selectConnection')"
          @mousedown.stop
          @click="toggleConnectionMultiSelection"
        >
          <Check v-if="isConnectionSelectionChecked" class="h-3 w-3 text-primary" />
          <Square v-else class="h-3 w-3 stroke-[1.7]" />
        </button>
        <button
          v-if="node.type === 'connection-group'"
          type="button"
          role="checkbox"
          data-sidebar-group-selection-toggle="true"
          class="ml-auto flex h-4 w-4 shrink-0 items-center justify-center rounded text-muted-foreground/55 opacity-0 transition-colors transition-opacity hover:bg-secondary/45 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/sidebar-row:opacity-100"
          :class="{ 'opacity-100': isConnectionMultiSelectActive() || isConnectionGroupMultiSelectActive() || connectionGroupSelectionState !== 'none' }"
          :aria-label="connectionGroupSelectionState === 'all' ? t('connectionGroup.deselectGroup') : t('connectionGroup.selectGroup')"
          :aria-checked="connectionGroupSelectionState === 'partial' ? 'mixed' : connectionGroupSelectionState === 'all'"
          @mousedown.stop
          @click="toggleConnectionGroupMultiSelection"
        >
          <Check v-if="connectionGroupSelectionState === 'all'" class="h-3 w-3 text-primary" />
          <Minus v-else-if="connectionGroupSelectionState === 'partial'" class="h-3 w-3 text-primary" />
          <Square v-else class="h-3 w-3 stroke-[1.7]" />
        </button>
      </div>
      <template v-if="detailTooltip" #content>
        <ConnectionDetailContent :rows="detailTooltip.rows" />
      </template>
    </LightTooltip>
  </div>
</template>

<style>
.sidebar-object-comment {
  color: var(--muted-foreground);
  /* Relative to the sidebar tree root font size so comments follow the sidebarFontSize setting. */
  font-size: 0.85em;
  line-height: 1.25;
  opacity: 0.6;
  /* Sidebar rows repaint on hover; avoid heavier font shaping and fallback here. */
  text-rendering: auto;
}

.sidebar-object-comment--right {
  width: max-content;
  max-width: 100%;
  flex-shrink: 999;
}

.sidebar-object-comment--horizontal {
  flex: 0 0 auto;
  min-width: max-content;
  max-width: none;
  overflow: visible;
  white-space: nowrap;
}

.sidebar-object-comment--windows {
  /* Inherit the interface font; only adjust readability on Windows. */
  font-size: 1em;
  font-weight: 500;
  opacity: 1;
}

.sidebar-connection-endpoint {
  color: var(--muted-foreground);
  /* Matches the connection detail tooltip (text-xs ≈ 12px at the default sidebar font size) and scales with the sidebar font size setting. */
  font-size: 0.85em;
  line-height: 1.25;
  opacity: 0.7;
  /* Two name-sized characters of gap; this element's own font is 0.85em, so scale the 2em back to the row font. */
  margin-left: calc(2em / 0.85);
}

.tree-connection-label {
  font-weight: 400;
  font-variation-settings: "wght" 480;
}

.tree-object-label {
  font-weight: 400;
  font-variation-settings: "wght" 430;
}

.tree-object-label.font-semibold {
  font-weight: 600;
  font-variation-settings: "wght" 600;
}

.tree-item-connection-tint {
  isolation: isolate;
  background-color: transparent !important;
}

.tree-item-connection-tint::before {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  /* Bleed the tint to the sidebar scroller's own width (see container-type on
     .connection-tree-scroller) rather than an unbounded -9999px, which used
     to inflate the scroller's scrollWidth once sidebarAllowHorizontalScroll
     turned on overflow-x (issue #8061). max() keeps the tint on rows wider
     than the scroller; the plain % line is the fallback for engines that
     drop cqw units. */
  width: 100%;
  width: max(100%, 100cqw);
  z-index: 0;
  background-color: var(--tree-connection-row-bg);
  border-radius: inherit;
  pointer-events: none;
}

/* Insertion lines are overlays, not flex content. Keep the tint's content
   positioning off them so their left/right offsets span the row. */
.tree-item-connection-tint > :not(.tree-item-drop-indicator) {
  position: relative;
  z-index: 1;
}

.tree-item-drop-indicator {
  position: absolute;
  z-index: 2;
}

.tree-item-connection-tint:hover,
.tree-item-connection-tint.tree-item-active,
.tree-item-connection-tint.tree-item-active:focus {
  background-color: transparent !important;
}

.tree-item-connection-tint:hover::before {
  background-color: var(--tree-connection-row-hover-bg, var(--tree-connection-row-bg));
}

.tree-table-search-control {
  position: relative;
  isolation: isolate;
  background-color: transparent;
}

.tree-table-search-control::before {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  /* See .tree-item-connection-tint::before above: bound to the scroller's
     own width instead of -9999px so this can't inflate scrollWidth. */
  width: 100%;
  width: max(100%, 100cqw);
  z-index: 0;
  background-color: var(--tree-table-search-row-bg);
  pointer-events: none;
}

.tree-table-search-control > * {
  position: relative;
  z-index: 1;
}

.tree-item-active {
  /* The plain --sidebar-accent is nearly indistinguishable from the sidebar
     background in the default light theme. Mix in --sidebar-primary so a
     located row stays visible after focus returns to the SQL editor (#17281). */
  --tree-selection-bg: var(--tree-connection-active-bg, color-mix(in srgb, var(--sidebar-primary) 14%, var(--sidebar-accent)));
  --tree-selection-focus-bg: rgb(211 227 245);
  background-color: var(--tree-selection-bg) !important;
}

:root.dark .tree-item-active {
  --tree-selection-focus-bg: rgb(33 60 89);
}

.tree-item-active:focus {
  --tree-selection-bg: var(--tree-connection-active-focus-bg, var(--tree-selection-focus-bg));
}

/* Multi-selection stays distinct when focus moves out of the tree. */
.tree-item-active--selection-set,
.tree-item-active--selection-set:focus {
  --tree-selection-bg: var(--tree-selection-focus-bg);
}

.tree-item-active :is(.tree-object-label, .tree-connection-label) {
  color: var(--sidebar-accent-foreground);
}

/* Keep the active lead row emphasized, but do not make every row in a
   multi-selection (Shift/Ctrl/Cmd) switch to the heavier 600 weight: that
   reads as the font growing when a range is selected (#15576). */
.tree-item-active:not(.tree-item-active--selection-set) :is(.tree-object-label, .tree-connection-label) {
  font-weight: 600;
  font-variation-settings: "wght" 600;
}

.tree-item-active:not(.tree-item-connection-tint),
.tree-item-connection-tint.tree-item-active::before {
  box-shadow: inset 3px 0 0 var(--sidebar-primary);
}

.tree-item-connection-tint.tree-item-active::before {
  /* Keep the selection tint behind labels inside display: contents wrappers. */
  z-index: -1;
  background-color: var(--tree-selection-bg);
}

/* Locate highlight: strong warning tint plus an inset ring so the located row
   is easy to spot even in fullscreen; ConnectionTree removes the class after
   the locate flash duration. */
.tree-item-highlight {
  --tree-locate-bg: color-mix(in srgb, var(--warning) 30%, transparent);
  --tree-locate-ring: var(--warning);
  background-color: var(--tree-locate-bg) !important;
  box-shadow: inset 0 0 0 2px var(--tree-locate-ring) !important;
}

:root.dark .tree-item-highlight {
  --tree-locate-bg: color-mix(in srgb, var(--warning) 32%, transparent);
}

.tree-item-connection-tint.tree-item-highlight {
  background-color: transparent !important;
}

.tree-item-connection-tint.tree-item-highlight::before {
  background-color: var(--tree-locate-bg) !important;
  box-shadow: inset 0 0 0 2px var(--tree-locate-ring);
}

.sidebar-search-highlight {
  background-color: rgba(250, 204, 21, 0.42);
  color: inherit;
  font-weight: inherit;
  border-radius: 2px;
  padding: 0;
}

:root.dark .sidebar-search-highlight {
  background-color: rgba(245, 158, 11, 0.36);
}

.tree-item-active .sidebar-search-highlight {
  background-color: rgba(250, 204, 21, 0.52);
}

:root.dark .tree-item-active .sidebar-search-highlight {
  background-color: rgba(245, 158, 11, 0.44);
}
</style>
