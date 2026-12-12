<script setup lang="ts">
import { usesLightweightMysqlBrowser } from "@/lib/database/mysqlBrowserLoading";
import { OBJECT_BROWSER_COMPACT_WIDTHS, normalizeObjectBrowserCompactWidth, type ObjectBrowserCompactWidth } from "@/lib/table/objectBrowserCompactWidth";
import { computed, nextTick, onActivated, onBeforeUnmount, ref, watch } from "vue";
import { RecycleScroller } from "vue-virtual-scroller";
import { ArrowDown, ArrowUp, Check, ChevronDown, Copy, Database, FilePlus2, GripVertical, Grid3X3, LayoutGrid, List, Loader2, RefreshCw, Search, Settings2, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import ToolbarOverflowMenu from "@/components/ui/ToolbarOverflowMenu.vue";
import CustomContextMenu, { type ContextMenuItem } from "@/components/ui/CustomContextMenu.vue";
import { openSidebarDangerDialog } from "@/lib/sidebar/sidebarDangerDialog";
import { useDatabaseBrowserMutation } from "@/lib/database/databaseBrowserActions";
import { canClearDefaultDatabase } from "@/lib/database/defaultDatabase";
import { supportsShowCreateDatabase } from "@/lib/database/databaseDdl";
import DatabaseDdlDialog from "@/components/objects/DatabaseDdlDialog.vue";
import { connectionUsesConnectionRootSchemaMode } from "@/lib/database/jdbcDialect";
import { objectBrowserTargetForNamespaceRow } from "@/lib/database/objectBrowserTarget";
import SidebarTreeRuntimeHost from "@/components/sidebar/SidebarTreeRuntimeHost.vue";
import SidebarTreeItemDialogs from "@/components/sidebar/SidebarTreeItemDialogs.vue";
import TableStructurePeekDialog from "@/components/editor/TableStructurePeekDialog.vue";
import { useTableStructurePeek } from "@/composables/useTableStructurePeek";
import { useToolbarOverflow } from "@/composables/useToolbarOverflow";
import { useToast } from "@/composables/useToast";
import { translateBackendError } from "@/i18n/backend-errors";
import * as api from "@/lib/backend/api";
import { filterDatabaseNamesForConnection, filterSchemaNamesForConnection } from "@/lib/database/visibleDatabases";
import { objectBrowserTypography } from "@/lib/table/objectBrowserTypography";
import { formatObjectBrowserBytes, formatObjectBrowserTimestamp } from "@/lib/table/objectBrowserRows";
import { requestObjectBrowserSearchFocus } from "@/lib/tabs/objectBrowserSearchFocus";
import { useTabUiState } from "@/lib/tabs/tabUiState";
import { useQueryStore } from "@/stores/queryStore";
import { useConnectionStore } from "@/stores/connectionStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useSidebarMenuPresentation } from "@/composables/useSidebarMenuPresentation";
import type { ConnectionConfig, TreeNode } from "@/types/database";
import { copyToClipboard } from "@/lib/common/clipboard";
import { formatRowsAsSpreadsheetTsv } from "@/lib/common/tableClipboard";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { popupTriggerKeepsFocusOnMousedown } from "@/lib/common/popupTriggerFocus";
import DangerConfirmDialog from "@/components/editor/DangerConfirmDialog.vue";
import { createDatabaseCollationOptionsForCharset, parseCreateDatabaseCharsetMetadata, type CreateDatabaseCharsetMetadata } from "@/lib/database/createDatabaseCharsetOptions";
import { editableDatabasePropertyGroups } from "@/lib/database/databasePropertyEditing";
import { executeWithProductionSqlGuard } from "@/lib/database/productionExecutionGuard";
import { MYSQL_CHARACTER_SETS_SQL, MYSQL_COLLATIONS_SQL, mysqlTableCharsetFromCollation, mysqlTableCollationBelongsToCharset } from "@/lib/table/mysqlTableCollation";

type DatabaseRow = {
  name: string;
  sizeBytes: number | null;
  createdAt: string | null;
  updatedAt: string | null;
  comment: string | null;
  defaultCharset: string | null;
  defaultCollation: string | null;
};

type DatabaseBrowserColumnKey = "name" | "sizeBytes" | "createdAt" | "updatedAt" | "defaultCharset" | "defaultCollation" | "comment";
type DatabaseBrowserSortKey = DatabaseBrowserColumnKey;
type SortDirection = "asc" | "desc";

const DEFAULT_COLUMN_WIDTHS: Record<DatabaseBrowserColumnKey, number> = {
  name: 260,
  sizeBytes: 100,
  createdAt: 150,
  updatedAt: 150,
  defaultCharset: 130,
  defaultCollation: 170,
  comment: 260,
};
const DATABASE_BROWSER_COLUMN_KEYS = Object.keys(DEFAULT_COLUMN_WIDTHS) as DatabaseBrowserColumnKey[];

interface DatabaseBrowserTabUiState {
  search?: string;
  sortKey?: DatabaseBrowserSortKey;
  sortDirection?: SortDirection;
  columnWidths?: Partial<Record<DatabaseBrowserColumnKey, number>>;
  scrollTop?: number;
  scrollLeft?: number;
}

const props = defineProps<{
  connection: ConnectionConfig;
}>();

const { initialState: restoredUiState, track: trackUiState } = useTabUiState<DatabaseBrowserTabUiState>({}, "DatabaseBrowser");
const { t } = useI18n();
const queryStore = useQueryStore();
const connectionStore = useConnectionStore();
const settingsStore = useSettingsStore();
const { presentMenu, SidebarMenuPreferencesDialog, sidebarMenuPreferencesOpen, sidebarMenuPreferences } = useSidebarMenuPresentation();
const { target: tableStructureTarget, columns: tableStructureColumns, loading: tableStructureLoading, error: tableStructureError, open: openTableStructurePeek, close: closeTableStructurePeek } = useTableStructurePeek();
const searchInput = ref<InstanceType<typeof Input>>();
const search = ref(restoredUiState.search ?? "");
const rows = ref<DatabaseRow[]>([]);
const loading = ref(false);
const error = ref("");
const { toast } = useToast();
const sortKey = ref<DatabaseBrowserSortKey>(DATABASE_BROWSER_COLUMN_KEYS.includes(restoredUiState.sortKey as DatabaseBrowserColumnKey) ? restoredUiState.sortKey! : "name");
const sortDirection = ref<SortDirection>(restoredUiState.sortDirection === "desc" ? "desc" : "asc");
const columnWidths = ref<Record<DatabaseBrowserColumnKey, number>>(
  Object.fromEntries(
    DATABASE_BROWSER_COLUMN_KEYS.map((key) => {
      const restored = restoredUiState.columnWidths?.[key];
      return [key, typeof restored === "number" && Number.isFinite(restored) ? Math.max(key === "name" || key === "comment" ? 120 : 72, restored) : DEFAULT_COLUMN_WIDTHS[key]];
    }),
  ) as Record<DatabaseBrowserColumnKey, number>,
);
const scrollTop = ref(typeof restoredUiState.scrollTop === "number" && Number.isFinite(restoredUiState.scrollTop) ? Math.max(0, restoredUiState.scrollTop) : 0);
const scrollLeft = ref(typeof restoredUiState.scrollLeft === "number" && Number.isFinite(restoredUiState.scrollLeft) ? Math.max(0, restoredUiState.scrollLeft) : 0);
const listScrollerRef = ref<HTMLElement | null>(null);
const listOuterRef = ref<HTMLElement | null>(null);
const gridScrollerRef = ref<HTMLElement | null>(null);
let stopColumnResize: (() => void) | null = null;
let refreshGeneration = 0;
let restoreScrollFrame = 0;
let isRestoringScroll = false;
const sidebarRuntimeHost = ref<InstanceType<typeof SidebarTreeRuntimeHost> | null>(null);
const sidebarRuntimeNode: TreeNode = { id: "__database-browser-runtime__", label: "", type: "connection-group" };
const sidebarDialogController = ref<Record<string, any> | null>(null);

trackUiState(() => ({
  search: search.value,
  sortKey: sortKey.value,
  sortDirection: sortDirection.value,
  columnWidths: columnWidths.value,
  scrollTop: scrollTop.value,
  scrollLeft: scrollLeft.value,
}));

const hasSize = computed(() => rows.value.some((row) => row.sizeBytes != null));
const hasCreatedAt = computed(() => rows.value.some((row) => !!row.createdAt?.trim()));
const hasUpdatedAt = computed(() => rows.value.some((row) => !!row.updatedAt?.trim()));
const hasComment = computed(() => rows.value.some((row) => !!row.comment?.trim()));
const hasDefaultCharset = computed(() => rows.value.some((row) => !!row.defaultCharset?.trim()));
const hasDefaultCollation = computed(() => rows.value.some((row) => !!row.defaultCollation?.trim()));
const viewMode = computed(() => settingsStore.editorSettings.objectBrowserViewMode);
const isListView = computed(() => viewMode.value === "list");
const isGridView = computed(() => viewMode.value === "grid");
const isCompactView = computed(() => viewMode.value === "compact");
const compactCardWidth = computed(() => normalizeObjectBrowserCompactWidth(settingsStore.editorSettings.objectBrowserCompactWidth));

function setCompactCardWidth(width: ObjectBrowserCompactWidth) {
  settingsStore.updateEditorSettings({ objectBrowserCompactWidth: width });
}

// Measured condensation for the header row: tier 1 moves the sort/view
// controls into the overflow menu, tier 2 drops the connection chip (the tab
// title already carries it). See useToolbarOverflow for the tier contract.
const toolbarRef = ref<HTMLElement | null>(null);
// The connection chip renders `connection.name`, so a rename changes the row's
// content extent without changing its width — track the name, not just the id.
const { tier: toolbarTier } = useToolbarOverflow(toolbarRef, [() => props.connection.id, () => props.connection.name, () => settingsStore.editorSettings.objectBrowserViewMode]);
const showToolbarOverflow = computed(() => toolbarTier.value >= 1);
const showConnectionChip = computed(() => toolbarTier.value < 2);
const showInlineSortAndView = computed(() => toolbarTier.value < 1);

const columns = computed<DatabaseBrowserColumnKey[]>(() => {
  const next: DatabaseBrowserColumnKey[] = ["name"];
  if (hasSize.value) next.push("sizeBytes");
  if (hasCreatedAt.value) next.push("createdAt");
  if (hasUpdatedAt.value) next.push("updatedAt");
  if (hasDefaultCharset.value) next.push("defaultCharset");
  if (hasDefaultCollation.value) next.push("defaultCollation");
  if (hasComment.value) next.push("comment");
  return next;
});
const columnVisibility = ref<Partial<Record<DatabaseBrowserColumnKey, boolean>>>({});
const columnVisibilityStorageKey = computed(() => `dbx-database-browser-columns:v1:${props.connection.id}`);
const columnDefinitions = computed(() => columns.value.map((key) => ({ key, label: columnLabel(key) })));
function isColumnVisible(key: DatabaseBrowserColumnKey) {
  return key === "name" || columnVisibility.value[key] !== false;
}
function toggleColumnVisibility(key: DatabaseBrowserColumnKey) {
  if (key === "name") return;
  columnVisibility.value = { ...columnVisibility.value, [key]: !isColumnVisible(key) };
  localStorage.setItem(columnVisibilityStorageKey.value, JSON.stringify(columnVisibility.value));
}
function loadColumnVisibility() {
  try {
    const saved = JSON.parse(localStorage.getItem(columnVisibilityStorageKey.value) || "{}");
    if (saved && typeof saved === "object") columnVisibility.value = saved;
  } catch {
    columnVisibility.value = {};
  }
}
watch(columnVisibilityStorageKey, loadColumnVisibility, { immediate: true });

const visibleColumns = computed(() => columns.value.filter(isColumnVisible));
const browserTypography = computed(() =>
  objectBrowserTypography(settingsStore.editorSettings, {
    listData: visibleColumns.value.some((key) => key === "sizeBytes" || key === "createdAt" || key === "updatedAt"),
    listComments: visibleColumns.value.includes("comment"),
    cardData: hasSize.value,
  }),
);
const gridTemplateColumns = computed(() => visibleColumns.value.map((key, index) => (index === visibleColumns.value.length - 1 ? `minmax(${columnWidths.value[key]}px, 1fr)` : `${columnWidths.value[key]}px`)).join(" "));
const gridMinWidth = computed(() => visibleColumns.value.reduce((total, key) => total + columnWidths.value[key], 0) + Math.max(0, visibleColumns.value.length - 1) * 12 + 24);
const sortKeyOptions = computed(() => columns.value);

const visibleRows = computed(() => {
  const query = search.value.trim().toLocaleLowerCase();
  const filtered = rows.value.filter((row) => !query || row.name.toLocaleLowerCase().includes(query) || row.comment?.toLocaleLowerCase().includes(query));
  return [...filtered].sort((left, right) => compareRows(left, right, sortKey.value, sortDirection.value));
});

// ---- Virtualized rendering ----
// A ProxySQL front end can list tens of thousands of databases; mounting every
// row (each with its context menu) froze and then crashed the renderer. As in
// ObjectBrowser, list rows go through RecycleScroller and cards are chunked into
// fixed-height grid rows, so only the visible ones mount.
const DATABASE_GRID_MIN_CARD_WIDTH = 160; // former `minmax(160px, 1fr)` floor
const DATABASE_GRID_GAP = 12;
const DATABASE_COMPACT_GAP = 4;
const gridGap = computed(() => (isCompactView.value ? DATABASE_COMPACT_GAP : DATABASE_GRID_GAP));
const gridRowHeight = computed(() => {
  const { cardHeight, timestampHeight, commentHeight, compactHeight } = browserTypography.value;
  if (isCompactView.value) return compactHeight + gridGap.value;
  return cardHeight + (Number(hasCreatedAt.value) + Number(hasUpdatedAt.value)) * timestampHeight + (hasComment.value ? commentHeight : 0) + gridGap.value;
});
const gridContainerRef = ref<HTMLElement | null>(null);
const gridColumns = ref(1);
let gridResizeObserver: ResizeObserver | null = null;

const gridMinCardWidth = computed(() => {
  if (isCompactView.value) return compactCardWidth.value;
  if (hasCreatedAt.value || hasUpdatedAt.value) return Math.max(DATABASE_GRID_MIN_CARD_WIDTH, browserTypography.value.timestampCardWidth);
  return DATABASE_GRID_MIN_CARD_WIDTH;
});

function recomputeGridColumns(width: number) {
  const minWidth = gridMinCardWidth.value;
  gridColumns.value = Math.max(1, Math.floor((width + gridGap.value) / (minWidth + gridGap.value)));
}

function gridContentWidth(el: HTMLElement): number {
  const style = getComputedStyle(el);
  return el.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
}

// The grid container mounts only in card views, so (re)attach the observer whenever it appears.
watch(
  gridContainerRef,
  (el) => {
    gridResizeObserver?.disconnect();
    gridResizeObserver = null;
    if (!el) return;
    recomputeGridColumns(gridContentWidth(el));
    gridResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) recomputeGridColumns(entry.contentRect.width);
    });
    gridResizeObserver.observe(el);
  },
  { flush: "post" },
);
watch([viewMode, gridMinCardWidth], () =>
  nextTick(() => {
    if (gridContainerRef.value) recomputeGridColumns(gridContentWidth(gridContainerRef.value));
  }),
);

const gridRows = computed(() => {
  const columns = gridColumns.value;
  const chunks: Array<{ key: string; cards: DatabaseRow[] }> = [];
  for (let index = 0; index < visibleRows.value.length; index += columns) chunks.push({ key: `row-${index}`, cards: visibleRows.value.slice(index, index + columns) });
  return chunks;
});

// RecycleScroller is a component: the scroll position lives on its root element,
// which keeps the existing scroll persistence working on plain element refs.
function recycleScrollerElement(instance: unknown): HTMLElement | null {
  return instance && typeof instance === "object" && "$el" in instance && instance.$el instanceof HTMLElement ? instance.$el : null;
}

function setListScroller(instance: unknown) {
  listScrollerRef.value = recycleScrollerElement(instance);
}

function setGridScroller(instance: unknown) {
  gridScrollerRef.value = recycleScrollerElement(instance);
}

function onDatabaseRowMousedown(event: MouseEvent) {
  // The row is focusable, so macOS WebKit moves focus to it when a trigger is
  // pressed; Reka then dismisses the picker as a focus-outside (#16262).
  if (popupTriggerKeepsFocusOnMousedown(event)) event.preventDefault();
}

function openDatabase(database: string) {
  const target = objectBrowserTargetForNamespaceRow(props.connection, database);
  const tabId = queryStore.openObjectBrowser(props.connection.id, target.database, target.schema);
  void nextTick(() => requestObjectBrowserSearchFocus(tabId));
}

const pendingCapacity = new Set<string>();
async function loadDatabaseCapacity(name: string) {
  const generation = refreshGeneration;
  const connectionId = props.connection.id;
  const key = JSON.stringify([connectionId, generation, name]);
  if (pendingCapacity.has(key)) return;
  pendingCapacity.add(key);
  try {
    const sizes = await api.listDatabaseStorage(connectionId, [name]);
    if (generation !== refreshGeneration || connectionId !== props.connection.id) return;
    const size = sizes.find((item) => item.name === name);
    if (size) rows.value = rows.value.map((row) => (row.name === name ? { ...row, sizeBytes: size.size_bytes ?? null } : row));
  } catch (cause) {
    if (generation === refreshGeneration && connectionId === props.connection.id) toast(translateBackendError(t, cause), 5000);
  } finally {
    pendingCapacity.delete(key);
  }
}

function databaseContextMenuItems(row: DatabaseRow): ContextMenuItem[] {
  const target = objectBrowserTargetForNamespaceRow(props.connection, row.name);
  const node: TreeNode = { id: `${props.connection.id}:${row.name}`, label: row.name, type: "database", connectionId: props.connection.id, database: target.database, schema: target.schema };
  const capacityItem: ContextMenuItem = {
    label: t("objects.loadCapacity"),
    icon: Database,
    action: () => {
      void loadDatabaseCapacity(row.name);
    },
  };
  const runtimeItems = sidebarRuntimeHost.value?.buildContextMenu(node);
  if (runtimeItems?.length) return presentMenu([...removeUnsupportedDatabaseItems(runtimeItems), ...(usesLightweightMysqlBrowser(props.connection) ? [capacityItem] : [])], "database");
  const isDefault = props.connection.database === row.name;
  return presentMenu(
    [
      ...(usesLightweightMysqlBrowser(props.connection) ? [capacityItem] : []),
      { sidebarActionId: "contextMenu.viewData", label: t("contextMenu.viewData"), action: () => openDatabase(row.name), icon: Database },
      ...(supportsShowCreateDatabase(props.connection)
        ? [
            {
              sidebarActionId: "contextMenu.viewDdl",
              label: t("contextMenu.viewDdl"),
              action: () => openDatabaseDdl({ database: target.database, schema: target.schema }),
              icon: Copy,
            },
          ]
        : []),
      {
        sidebarActionId: "contextMenu.newQuery",
        label: t("contextMenu.newQuery"),
        action: () => queryStore.createTab(props.connection.id, target.database, `${row.name} - ${t("contextMenu.newQuery")}`, "query", target.schema, undefined, undefined, { forceNew: true }),
        icon: FilePlus2,
        shortcut: settingsStore.editorSettings.shortcuts.newQuery,
      },
      { sidebarActionId: "contextMenu.copyName", label: t("contextMenu.copyName"), action: () => copyToClipboard(row.name), icon: Copy },
      { label: "", separator: true },
      {
        label: isDefault ? t("contextMenu.clearDefaultDatabase") : t("contextMenu.setDefaultDatabase"),
        action: () => (isDefault ? connectionStore.clearDefaultDatabase(props.connection.id) : connectionStore.setDefaultDatabase(props.connection.id, row.name)),
        disabled: isDefault && !canClearDefaultDatabase(props.connection.db_type),
        icon: Database,
      },
      { label: "", separator: true },
      { sidebarActionId: "contextMenu.refreshTab", label: t("contextMenu.refreshTab"), action: () => refresh(), icon: RefreshCw },
    ],
    "database",
  );
}

function removeUnsupportedDatabaseItems(items: ContextMenuItem[]): ContextMenuItem[] {
  // The sidebar's AI action needs the sidebar-level AI panel owner, and the
  // visible-schemas item emits "open-visible-schemas" which only the sidebar
  // tree handles. The database browser wires neither, so do not expose menu
  // items that would otherwise be a silent no-op here.
  const supported = items.flatMap((item) => {
    if (item.label.startsWith(t("contextMenu.addToAi")) || item.label === t("visibleSchemas.title")) return [];
    if (!item.children) return [item];
    const children = removeUnsupportedDatabaseItems(item.children);
    return children.length ? [{ ...item, children }] : [];
  });
  return supported.filter((item, index) => !item.separator || (index > 0 && index < supported.length - 1 && !supported[index - 1]?.separator));
}

function openDatabaseFromSidebar(node: TreeNode) {
  if (node.database) openDatabase(node.database);
}

const databaseDdlTarget = ref<{ database: string; catalog?: string; schema?: string } | null>(null);
const databaseDdlOpen = ref(false);

function openDatabaseDdl(target: { database: string; catalog?: string; schema?: string }) {
  databaseDdlTarget.value = target;
  databaseDdlOpen.value = true;
}

watch(databaseDdlOpen, (open) => {
  if (!open) databaseDdlTarget.value = null;
});

function openSidebarDatabaseDdl(node: TreeNode) {
  if (node.database) openDatabaseDdl({ database: node.database, catalog: node.catalog, schema: node.schema });
}

function openSidebarTableStructure(node: TreeNode) {
  if (!node.connectionId) return;
  void openTableStructurePeek(node);
}

function columnLabel(key: DatabaseBrowserColumnKey): string {
  if (key === "name") return t("objects.name");
  if (key === "sizeBytes") return t("objects.size");
  if (key === "createdAt") return t("objects.createdAt");
  if (key === "updatedAt") return t("objects.updatedAt");
  if (key === "defaultCharset") return t("databaseBrowser.defaultCharset");
  if (key === "defaultCollation") return t("databaseBrowser.defaultCollation");
  return t("objects.comment");
}

function displayValue(row: DatabaseRow, key: DatabaseBrowserColumnKey): string {
  if (key === "name") return row.name;
  if (key === "sizeBytes") return row.sizeBytes == null ? "" : formatObjectBrowserBytes(row.sizeBytes);
  if (key === "createdAt") return formatObjectBrowserTimestamp(row.createdAt);
  if (key === "updatedAt") return formatObjectBrowserTimestamp(row.updatedAt);
  if (key === "defaultCharset") return row.defaultCharset || "";
  if (key === "defaultCollation") return row.defaultCollation || "";
  return row.comment || "";
}

// ---- MySQL 数据库默认字符集 / 排序规则：下拉选择后执行 ALTER DATABASE ----
const mysqlCharsetMetadata = ref<CreateDatabaseCharsetMetadata | undefined>();
const mysqlCharsetMetadataLoading = ref(false);
const mysqlCharsetMetadataError = ref("");
let mysqlCharsetMetadataRequestId = 0;
/** 同一时刻只允许打开一个下拉，避免虚拟滚动复用行时残留多个浮层。 */
const mysqlCharsetMenuTarget = ref<{ database: string; kind: "charset" | "collation" } | null>(null);
const mysqlCharsetOptions = computed<string[]>(() => mysqlCharsetMetadata.value?.charsets ?? []);
const mysqlCharsetChangeTarget = ref<{ row: DatabaseRow; charset: string; collation: string } | null>(null);
const mysqlCharsetChangeSql = ref("");
const showMysqlCharsetChangeConfirm = ref(false);
const mysqlCharsetChangeExecuting = ref(false);
const mysqlCharsetChangeLabel = computed(() => (mysqlCharsetChangeTarget.value ? `\`${mysqlCharsetChangeTarget.value.row.name}\`` : ""));

function canChangeDatabaseCharset(row: DatabaseRow): boolean {
  return editableDatabasePropertyGroups(props.connection, { type: "database", database: row.name }).includes("charsetCollation");
}

function mysqlCollationOptionsForCharset(charset: string): string[] {
  const metadata = mysqlCharsetMetadata.value;
  if (!metadata) return [];
  // 统计信息里没有数据库排序规则时，退回全量列表，选中后由排序规则反推字符集。
  if (!charset.trim()) return Array.from(new Set(Object.values(metadata.collationsByCharset).flat()));
  return createDatabaseCollationOptionsForCharset(charset, metadata.collationsByCharset);
}

async function loadMysqlCharsetMetadata(force = false) {
  if (!force && (mysqlCharsetMetadataLoading.value || mysqlCharsetMetadata.value)) return;
  const requestId = ++mysqlCharsetMetadataRequestId;
  mysqlCharsetMetadataLoading.value = true;
  mysqlCharsetMetadataError.value = "";
  try {
    await connectionStore.ensureConnected(props.connection.id);
    const [charsetResult, collationResult] = await Promise.all([api.executeQuery(props.connection.id, "", MYSQL_CHARACTER_SETS_SQL, undefined, undefined, { maxRows: 1000 }), api.executeQuery(props.connection.id, "", MYSQL_COLLATIONS_SQL, undefined, undefined, { maxRows: 10000 })]);
    if (requestId !== mysqlCharsetMetadataRequestId) return;
    mysqlCharsetMetadata.value = parseCreateDatabaseCharsetMetadata(charsetResult, collationResult);
  } catch (e: any) {
    if (requestId !== mysqlCharsetMetadataRequestId) return;
    mysqlCharsetMetadataError.value = translateBackendError(t, e);
  } finally {
    if (requestId === mysqlCharsetMetadataRequestId) mysqlCharsetMetadataLoading.value = false;
  }
}

function setMysqlCharsetMenuOpen(row: DatabaseRow, kind: "charset" | "collation", open: boolean) {
  const current = mysqlCharsetMenuTarget.value;
  mysqlCharsetMenuTarget.value = open ? { database: row.name, kind } : current?.database === row.name && current?.kind === kind ? null : current;
  if (open) void loadMysqlCharsetMetadata();
}

async function openMysqlCharsetChangeConfirm(row: DatabaseRow, charset: string, collation: string) {
  const sql = await api
    .buildUpdateDatabasePropertiesSql({
      databaseType: props.connection.db_type,
      driverProfile: props.connection.driver_profile,
      target: "database",
      name: row.name,
      charset,
      collation,
      identifierQuote: connectionStore.connectionIdentifierQuote?.(props.connection.id),
    })
    .catch(() => "");
  if (!sql) {
    toast(t("databaseBrowser.charsetChangeInvalid"), 5000);
    return;
  }
  mysqlCharsetChangeSql.value = sql;
  mysqlCharsetChangeTarget.value = { row, charset, collation };
  showMysqlCharsetChangeConfirm.value = true;
}

/** 换字符集时保留仍然合法的排序规则，否则退回该字符集的默认排序规则（服务端返回的首项）。 */
function mysqlCollationForCharset(row: DatabaseRow, charset: string): string {
  const current = (row.defaultCollation ?? "").trim();
  if (current && mysqlTableCollationBelongsToCharset(current, charset)) return current;
  return mysqlCollationOptionsForCharset(charset)[0] ?? "";
}

function selectMysqlDatabaseCharset(row: DatabaseRow, charset: string) {
  mysqlCharsetMenuTarget.value = null;
  const next = charset.trim();
  if (!next) return;
  const collation = mysqlCollationForCharset(row, next);
  if (next.toLowerCase() === (row.defaultCharset ?? "").trim().toLowerCase() && collation.toLowerCase() === (row.defaultCollation ?? "").trim().toLowerCase()) return;
  void openMysqlCharsetChangeConfirm(row, next, collation);
}

function selectMysqlDatabaseCollation(row: DatabaseRow, collation: string) {
  mysqlCharsetMenuTarget.value = null;
  const next = collation.trim();
  if (!next || next.toLowerCase() === (row.defaultCollation ?? "").trim().toLowerCase()) return;
  const charset = (row.defaultCharset ?? "").trim() || mysqlTableCharsetFromCollation(next);
  if (!charset) return;
  void openMysqlCharsetChangeConfirm(row, charset, next);
}

async function confirmMysqlDatabaseCharsetChange() {
  const target = mysqlCharsetChangeTarget.value;
  if (!target || mysqlCharsetChangeExecuting.value || !mysqlCharsetChangeSql.value) return;
  mysqlCharsetChangeExecuting.value = true;
  try {
    // Library-level charset/collation edits are DDL. Route them through the same
    // production gate the sidebar database-properties editor uses, so a
    // production target cannot be altered from a one-click dropdown.
    const executed = await executeWithProductionSqlGuard({
      connection: props.connection,
      database: target.row.name,
      sql: mysqlCharsetChangeSql.value,
      source: t("production.sourceObjectBrowser"),
      execute: async () => {
        await api.executeQuery(props.connection.id, target.row.name, mysqlCharsetChangeSql.value);
        return true;
      },
    });
    // The guard declined (production confirmation cancelled, or the connection
    // is read-only): the DDL was never sent, so report nothing as a success.
    if (executed !== true) return;
    toast(t("databaseBrowser.charsetChangeSuccess", { name: target.row.name, charset: target.charset, collation: target.collation }), 3000);
    showMysqlCharsetChangeConfirm.value = false;
    mysqlCharsetChangeTarget.value = null;
    await refresh();
    await connectionStore.loadDatabases?.(props.connection.id, { force: true }).catch(() => {});
  } catch (e: any) {
    toast(t("databaseBrowser.charsetChangeFailed", { message: translateBackendError(t, e) }), 5000);
  } finally {
    mysqlCharsetChangeExecuting.value = false;
  }
}

function databaseBrowserCopyColumns() {
  return visibleColumns.value.map((key) => ({
    label: columnLabel(key),
    value: (row: DatabaseRow) => displayValue(row, key),
  }));
}

async function copyDatabaseNames() {
  if (visibleRows.value.length === 0) return;
  try {
    await copyToClipboard(visibleRows.value.map((row) => row.name).join("\n"));
    toast(t("objects.copyNamesSuccess", { count: visibleRows.value.length }), 2000);
  } catch (e: any) {
    toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
  }
}

async function copyDatabasesAsTable() {
  if (visibleRows.value.length === 0) return;
  try {
    await copyToClipboard(formatRowsAsSpreadsheetTsv(visibleRows.value, databaseBrowserCopyColumns()));
    toast(t("objects.copyTableDataSuccess", { count: visibleRows.value.length }), 2000);
  } catch (e: any) {
    toast(t("grid.copyFailed", { message: e?.message || String(e) }), 5000);
  }
}

function compareRows(left: DatabaseRow, right: DatabaseRow, key: DatabaseBrowserSortKey, direction: SortDirection): number {
  const leftValue = key === "sizeBytes" ? (left.sizeBytes ?? -1) : displayValue(left, key).toLocaleLowerCase();
  const rightValue = key === "sizeBytes" ? (right.sizeBytes ?? -1) : displayValue(right, key).toLocaleLowerCase();
  const compared = typeof leftValue === "number" && typeof rightValue === "number" ? leftValue - rightValue : String(leftValue).localeCompare(String(rightValue), undefined, { numeric: true, sensitivity: "base" });
  if (compared !== 0) return direction === "asc" ? compared : -compared;
  return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" });
}

function sortIconFor(key: DatabaseBrowserSortKey) {
  if (sortKey.value !== key) return null;
  return sortDirection.value === "asc" ? ArrowUp : ArrowDown;
}

function initialSortDirection(key: DatabaseBrowserSortKey): SortDirection {
  return key === "sizeBytes" || key === "createdAt" || key === "updatedAt" ? "desc" : "asc";
}

function toggleSort(key: DatabaseBrowserSortKey) {
  if (sortKey.value === key) {
    sortDirection.value = sortDirection.value === "asc" ? "desc" : "asc";
    return;
  }
  sortKey.value = key;
  sortDirection.value = initialSortDirection(key);
}

function setViewMode(mode: "list" | "grid" | "compact") {
  settingsStore.updateEditorSettings({ objectBrowserViewMode: mode });
  scrollToTop();
}

function minimumColumnWidth(key: DatabaseBrowserColumnKey): number {
  return key === "name" || key === "comment" ? 120 : 72;
}

function onColumnResizeStart(key: DatabaseBrowserColumnKey, event: MouseEvent) {
  event.preventDefault();
  event.stopPropagation();
  stopColumnResize?.();
  const startX = event.clientX;
  const startWidth = columnWidths.value[key];
  const minWidth = minimumColumnWidth(key);
  document.body.classList.add("select-none", "cursor-col-resize");
  const onMove = (moveEvent: MouseEvent) => {
    columnWidths.value = { ...columnWidths.value, [key]: Math.max(minWidth, startWidth + moveEvent.clientX - startX) };
  };
  const onUp = () => {
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    document.body.classList.remove("select-none", "cursor-col-resize");
    stopColumnResize = null;
  };
  stopColumnResize = onUp;
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
}

function resetColumnWidth(key: DatabaseBrowserColumnKey, width: number, event: MouseEvent) {
  event.preventDefault();
  event.stopPropagation();
  columnWidths.value = { ...columnWidths.value, [key]: width };
}

function onListVerticalScroll(event: Event) {
  if (isRestoringScroll) return;
  const target = event.currentTarget;
  if (!(target instanceof HTMLElement)) return;
  scrollTop.value = Math.max(0, Math.round(target.scrollTop));
  if (target.scrollLeft > 0) {
    scrollLeft.value = Math.max(0, Math.round(target.scrollLeft));
  }
}

function onListHorizontalScroll(event: Event) {
  if (isRestoringScroll) return;
  const target = event.currentTarget;
  if (!(target instanceof HTMLElement)) return;
  scrollLeft.value = Math.max(0, Math.round(target.scrollLeft));
}

function onGridScroll(event: Event) {
  if (isRestoringScroll) return;
  const target = event.currentTarget;
  if (!(target instanceof HTMLElement)) return;
  scrollTop.value = Math.max(0, Math.round(target.scrollTop));
  scrollLeft.value = Math.max(0, Math.round(target.scrollLeft));
}

function applyScrollPosition() {
  const targetTop = scrollTop.value;
  const targetLeft = scrollLeft.value;
  if (!targetTop && !targetLeft) return;
  if (isListView.value) {
    if (listScrollerRef.value) {
      if (targetTop) listScrollerRef.value.scrollTop = targetTop;
      if (targetLeft) listScrollerRef.value.scrollLeft = targetLeft;
    }
    if (listOuterRef.value && targetLeft) {
      listOuterRef.value.scrollLeft = targetLeft;
    }
  } else if (gridScrollerRef.value) {
    if (targetTop) gridScrollerRef.value.scrollTop = targetTop;
    if (targetLeft) gridScrollerRef.value.scrollLeft = targetLeft;
  }
}

function restoreScrollPosition() {
  const targetTop = scrollTop.value;
  const targetLeft = scrollLeft.value;
  if (!targetTop && !targetLeft) return;
  if (restoreScrollFrame) window.cancelAnimationFrame(restoreScrollFrame);
  isRestoringScroll = true;
  void nextTick(() => {
    applyScrollPosition();
    restoreScrollFrame = window.requestAnimationFrame(() => {
      restoreScrollFrame = 0;
      applyScrollPosition();
      window.requestAnimationFrame(() => {
        isRestoringScroll = false;
      });
    });
  });
}

function scrollToTop() {
  if (restoreScrollFrame) {
    window.cancelAnimationFrame(restoreScrollFrame);
    restoreScrollFrame = 0;
  }
  isRestoringScroll = false;
  scrollTop.value = 0;
  scrollLeft.value = 0;
  if (listScrollerRef.value) {
    listScrollerRef.value.scrollTop = 0;
    listScrollerRef.value.scrollLeft = 0;
  }
  if (listOuterRef.value) {
    listOuterRef.value.scrollLeft = 0;
  }
  if (gridScrollerRef.value) {
    gridScrollerRef.value.scrollTop = 0;
    gridScrollerRef.value.scrollLeft = 0;
  }
}

async function refresh(): Promise<boolean> {
  const generation = ++refreshGeneration;
  loading.value = true;
  error.value = "";
  try {
    if (connectionUsesConnectionRootSchemaMode(props.connection)) {
      const database = props.connection.database || "";
      let schemas: Array<{ name: string; comment?: string | null }> = [];
      try {
        schemas = await api.listSchemaInfos(props.connection.id, database);
      } catch {
        const names = await api.listSchemas(props.connection.id, database, true).catch(() => []);
        schemas = names.map((name) => ({ name, comment: null }));
      }
      if (generation !== refreshGeneration) return true;
      if (schemas.length === 0) {
        const databases = await api.listDatabases(props.connection.id).catch(() => []);
        if (generation !== refreshGeneration) return true;
        schemas = databases.map((database) => ({ name: database.name, comment: database.comment ?? null }));
      }
      const visibleNames = new Set(
        filterSchemaNamesForConnection(
          schemas.map((schema) => schema.name),
          props.connection,
          database,
        ),
      );
      rows.value = schemas
        .filter((schema) => schema.name.trim() && visibleNames.has(schema.name))
        .map((schema) => ({
          name: schema.name,
          sizeBytes: null,
          createdAt: null,
          updatedAt: null,
          comment: schema.comment ?? null,
          defaultCharset: null,
          defaultCollation: null,
        }));
      loading.value = false;
      restoreScrollPosition();
      return true;
    }

    const databases = await api.listDatabases(props.connection.id);
    if (generation !== refreshGeneration) return true;
    const visibleNames = new Set(
      filterDatabaseNamesForConnection(
        databases.map((database) => database.name),
        props.connection,
      ),
    );
    rows.value = databases
      .filter((database) => database.name.trim() && visibleNames.has(database.name))
      .map((database) => ({
        name: database.name,
        sizeBytes: database.size_bytes ?? null,
        createdAt: database.created_at ?? null,
        updatedAt: database.updated_at ?? null,
        comment: database.comment ?? null,
        defaultCharset: database.default_charset ?? null,
        defaultCollation: database.default_collation ?? null,
      }));
    loading.value = false;
    restoreScrollPosition();

    // Name enumeration is cheap and should render immediately. Enrich the
    // rows separately. MySQL capacity is requested explicitly; this read only
    // supplies its inexpensive schema attributes.
    try {
      const metadata = await api.listDatabaseMetadata(props.connection.id);
      if (generation !== refreshGeneration) return true;
      const metadataByName = new Map(metadata.map((database) => [database.name, database]));
      rows.value = rows.value.map((row) => {
        const database = metadataByName.get(row.name);
        return database
          ? {
              ...row,
              sizeBytes: usesLightweightMysqlBrowser(props.connection) ? row.sizeBytes : (database.size_bytes ?? null),
              createdAt: database.created_at ?? null,
              updatedAt: database.updated_at ?? null,
              comment: database.comment ?? null,
              defaultCharset: database.default_charset ?? null,
              defaultCollation: database.default_collation ?? null,
            }
          : row;
      });
    } catch {
      // Names remain useful when optional metadata is unavailable or slow.
    }
  } catch (cause: any) {
    if (generation !== refreshGeneration) return true;
    rows.value = [];
    error.value = cause?.message || String(cause);
  } finally {
    if (generation === refreshGeneration) loading.value = false;
  }
  return true;
}

function focusSearch(): boolean {
  searchInput.value?.$el?.focus();
  return true;
}

function clearDatabaseSearch() {
  search.value = "";
  scrollToTop();
  searchInput.value?.$el?.focus();
}

watch(sortKeyOptions, (options) => {
  if (!options.includes(sortKey.value)) {
    sortKey.value = "name";
    sortDirection.value = "asc";
  }
});

watch(
  [listScrollerRef, gridScrollerRef, isListView],
  () => {
    restoreScrollPosition();
  },
  { flush: "post" },
);

watch(search, (next, prev) => {
  if (next !== prev) {
    scrollToTop();
  }
});

watch([sortKey, sortDirection], () => {
  scrollToTop();
});

let initialConnectionWatch = true;
watch(
  () => props.connection.id,
  () => {
    if (initialConnectionWatch) initialConnectionWatch = false;
    else {
      search.value = "";
      scrollToTop();
    }
    void refresh();
  },
  { immediate: true },
);

useDatabaseBrowserMutation(({ connectionId }) => {
  if (connectionId === props.connection.id) void refresh();
});

onActivated(() => {
  restoreScrollPosition();
});

onBeforeUnmount(() => {
  refreshGeneration++;
  stopColumnResize?.();
  gridResizeObserver?.disconnect();
  if (restoreScrollFrame) window.cancelAnimationFrame(restoreScrollFrame);
});

defineExpose({ focusSearch, refresh });
</script>

<template>
  <section class="flex h-full min-h-0 min-w-0 flex-col bg-background" :style="browserTypography.style">
    <div ref="toolbarRef" data-toolbar-row class="flex h-10 shrink-0 items-center gap-2 overflow-hidden border-b px-3">
      <span v-if="showConnectionChip" class="inline-flex max-w-[14rem] min-w-12 items-center truncate rounded border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium" :title="connection.name">
        {{ connection.name }}
      </span>
      <div class="relative min-w-24 flex-1">
        <Search class="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input ref="searchInput" v-model="search" class="h-7 pl-8 pr-6 text-xs" :placeholder="t('databaseBrowser.search')" />
        <button v-if="search" type="button" class="absolute right-1.5 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground" :aria-label="t('common.clear')" @click="clearDatabaseSearch">
          <X class="h-3 w-3" />
        </button>
      </div>
      <div v-if="showInlineSortAndView" class="flex h-7 shrink-0 items-center rounded border bg-muted/20 p-0.5">
        <select
          class="h-6 cursor-pointer appearance-none rounded-sm bg-transparent px-1.5 text-xs text-muted-foreground outline-none hover:text-foreground focus:text-foreground"
          :value="sortKey"
          :aria-label="t('objects.sortBy')"
          @change="toggleSort(($event.target as HTMLSelectElement).value as DatabaseBrowserSortKey)"
        >
          <option v-for="key in sortKeyOptions" :key="key" :value="key" class="bg-background text-foreground">{{ columnLabel(key) }}</option>
        </select>
        <button type="button" class="flex h-6 w-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-foreground" :title="sortDirection === 'asc' ? t('objects.sortAsc') : t('objects.sortDesc')" @click="sortDirection = sortDirection === 'asc' ? 'desc' : 'asc'">
          <ArrowUp v-if="sortDirection === 'asc'" class="h-3 w-3" />
          <ArrowDown v-else class="h-3 w-3" />
        </button>
      </div>
      <div v-if="showInlineSortAndView" class="flex h-7 shrink-0 items-center rounded border bg-muted/20 p-0.5">
        <button type="button" class="flex h-6 w-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-foreground" :class="{ 'bg-background text-foreground shadow-sm': isListView }" :title="t('objects.viewList')" @click="setViewMode('list')">
          <List class="h-3.5 w-3.5" />
        </button>
        <button type="button" class="flex h-6 w-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-foreground" :class="{ 'bg-background text-foreground shadow-sm': isGridView }" :title="t('objects.viewGrid')" @click="setViewMode('grid')">
          <LayoutGrid class="h-3.5 w-3.5" />
        </button>
        <button type="button" class="flex h-6 w-6 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-foreground" :class="{ 'bg-background text-foreground shadow-sm': isCompactView }" :title="t('objects.viewCompact')" @click="setViewMode('compact')">
          <Grid3X3 class="h-3.5 w-3.5" />
        </button>
        <select
          v-if="isCompactView"
          data-compact-width-select
          class="ml-1 h-6 shrink-0 cursor-pointer rounded-sm border-l bg-transparent px-1 text-xs text-muted-foreground outline-none hover:text-foreground focus:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
          :value="compactCardWidth"
          :aria-label="t('objects.compactCardWidth')"
          :title="t('objects.compactCardWidth')"
          @change="setCompactCardWidth(normalizeObjectBrowserCompactWidth(Number(($event.target as HTMLSelectElement).value)))"
        >
          <option v-for="width in OBJECT_BROWSER_COMPACT_WIDTHS" :key="width" :value="width" class="bg-background text-foreground">{{ width }}px</option>
        </select>
      </div>
      <div class="flex h-7 shrink-0 items-center">
        <Button variant="ghost" size="sm" class="h-7 rounded-r-none px-2 text-xs" :disabled="visibleRows.length === 0" @click="copyDatabaseNames">
          <Copy class="mr-1.5 h-3.5 w-3.5" />
          {{ t("objects.copyNames") }}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger as-child>
            <Button variant="ghost" size="icon" class="h-7 w-6 rounded-l-none border-l border-border/60" :aria-label="t('objects.copyOptions')" :title="t('objects.copyOptions')" data-database-copy-menu>
              <ChevronDown class="h-3.5 w-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" class="w-56">
            <DropdownMenuItem :disabled="visibleRows.length === 0" @select="copyDatabasesAsTable">
              <Copy class="h-3.5 w-3.5" />
              {{ t("objects.copyCurrentPageAsTable") }}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <Button variant="ghost" size="icon" class="h-7 w-7" :title="t('contextMenu.refreshTab')" :disabled="loading" @click="refresh">
        <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': loading }" />
      </Button>
      <ToolbarOverflowMenu v-if="showToolbarOverflow" :label="t('toolbar.moreActions')" button-class="h-7 w-7">
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <ArrowDown class="h-3.5 w-3.5" />
            {{ t("objects.sortBy") }}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem v-for="key in sortKeyOptions" :key="key" @select="toggleSort(key)">
              <Check v-if="sortKey === key" class="h-3.5 w-3.5" />
              {{ columnLabel(key) }}
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuItem @select="sortDirection = sortDirection === 'asc' ? 'desc' : 'asc'">
          <ArrowUp v-if="sortDirection === 'asc'" class="h-3.5 w-3.5" />
          <ArrowDown v-else class="h-3.5 w-3.5" />
          {{ sortDirection === "asc" ? t("objects.sortDesc") : t("objects.sortAsc") }}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem @select="setViewMode('list')">
          <List class="h-3.5 w-3.5" />
          {{ t("objects.viewList") }}
        </DropdownMenuItem>
        <DropdownMenuItem @select="setViewMode('grid')">
          <LayoutGrid class="h-3.5 w-3.5" />
          {{ t("objects.viewGrid") }}
        </DropdownMenuItem>
        <DropdownMenuItem @select="setViewMode('compact')">
          <Grid3X3 class="h-3.5 w-3.5" />
          {{ t("objects.viewCompact") }}
        </DropdownMenuItem>
        <DropdownMenuSub v-if="isCompactView">
          <DropdownMenuSubTrigger>{{ t("objects.compactCardWidth") }}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem v-for="width in OBJECT_BROWSER_COMPACT_WIDTHS" :key="width" @select="setCompactCardWidth(width)">
              <Check v-if="compactCardWidth === width" class="h-3.5 w-3.5" />
              {{ width }}px
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </ToolbarOverflowMenu>
    </div>

    <div v-if="loading && rows.length === 0" class="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"><Loader2 class="h-4 w-4 animate-spin" />{{ t("objects.loading") }}</div>
    <div v-else-if="error" class="flex flex-1 items-center justify-center px-6 text-center text-sm text-destructive">{{ t("databaseBrowser.loadFailed", { message: error }) }}</div>
    <div v-else-if="visibleRows.length === 0" class="flex flex-1 items-center justify-center text-sm text-muted-foreground">{{ t("databaseBrowser.empty") }}</div>
    <div v-else class="flex min-h-0 min-w-0 flex-1">
      <div v-if="isListView" ref="listOuterRef" class="dbx-workspace-scrollbar flex min-h-0 min-w-0 flex-1 flex-col overflow-x-auto overflow-y-hidden" @scroll.passive="onListHorizontalScroll">
        <div class="relative grid h-7 shrink-0 items-center gap-3 border-b bg-muted/40 px-3 text-xs font-medium text-muted-foreground" :style="{ gridTemplateColumns, minWidth: `${gridMinWidth}px` }">
          <div v-for="key in visibleColumns" :key="key" class="relative flex min-w-0 items-center">
            <button class="flex min-w-0 items-center gap-1 truncate pr-4 text-left" type="button" @click="toggleSort(key)">
              <span class="truncate">{{ columnLabel(key) }}</span
              ><component :is="sortIconFor(key)" v-if="sortIconFor(key)" class="h-3 w-3 shrink-0" />
            </button>
            <div
              v-if="visibleColumns[visibleColumns.length - 1] !== key"
              :data-database-column-resize="key"
              class="absolute -right-2 top-0 bottom-0 z-10 flex w-3 cursor-col-resize items-center justify-center text-muted-foreground/70 hover:bg-primary/30 hover:text-primary"
              @mousedown="onColumnResizeStart(key, $event)"
              @dblclick="resetColumnWidth(key, key === 'name' || key === 'comment' ? 260 : key === 'defaultCollation' ? 170 : key === 'defaultCharset' ? 130 : key === 'sizeBytes' ? 100 : 150, $event)"
            >
              <GripVertical class="h-3 w-3" />
            </div>
          </div>
          <Popover>
            <PopoverTrigger as-child>
              <button type="button" class="absolute right-1 top-1/2 z-10 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground" :title="t('objects.configureColumns')" :aria-label="t('objects.configureColumns')">
                <Settings2 class="h-3.5 w-3.5" />
              </button>
            </PopoverTrigger>
            <PopoverContent align="end" class="w-52 p-1">
              <div class="px-2 py-1.5 text-xs font-medium text-foreground">{{ t("objects.configureColumns") }}</div>
              <button v-for="column in columnDefinitions" :key="column.key" type="button" class="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-accent" :disabled="column.key === 'name'" @click="toggleColumnVisibility(column.key)">
                <span class="flex h-4 w-4 items-center justify-center rounded border" :class="isColumnVisible(column.key) ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-background text-transparent'"><Check class="h-3 w-3 stroke-[3]" /></span>
                <span class="truncate">{{ column.label }}</span>
              </button>
            </PopoverContent>
          </Popover>
        </div>
        <RecycleScroller
          :ref="setListScroller"
          class="database-browser-scroller dbx-workspace-scrollbar min-h-0 flex-1"
          data-database-browser-scroller="list"
          :style="{ '--dbx-database-grid-min-width': `${gridMinWidth}px` }"
          :items="visibleRows"
          :item-size="browserTypography.listHeight"
          :buffer="600"
          :skip-hover="true"
          key-field="name"
          @scroll.passive="onListVerticalScroll"
        >
          <template #default="{ item: row }">
            <div
              tabindex="0"
              class="dbx-object-list-row grid cursor-pointer items-center gap-3 border-b px-3 outline-none hover:bg-accent/50 focus-visible:bg-accent/50"
              :style="{ gridTemplateColumns, minWidth: `${gridMinWidth}px` }"
              @mousedown="onDatabaseRowMousedown"
              @dblclick="openDatabase(row.name)"
              @keydown.enter.prevent="openDatabase(row.name)"
            >
              <CustomContextMenu :items="() => databaseContextMenuItems(row)" v-slot="{ onContextMenu }">
                <div class="contents" @contextmenu="onContextMenu">
                  <div
                    v-for="key in visibleColumns"
                    :key="key"
                    class="min-w-0 truncate text-muted-foreground"
                    :class="{
                      'dbx-object-list-name flex items-center gap-2 font-medium text-foreground': key === 'name',
                      'text-xs': key === 'defaultCharset' || key === 'defaultCollation',
                      'dbx-object-timestamp tabular-nums': key === 'sizeBytes' || key === 'createdAt' || key === 'updatedAt',
                      'dbx-object-comment': key === 'comment',
                    }"
                    :title="displayValue(row, key)"
                  >
                    <Popover
                      v-if="(key === 'defaultCharset' || key === 'defaultCollation') && canChangeDatabaseCharset(row)"
                      :open="mysqlCharsetMenuTarget?.database === row.name && mysqlCharsetMenuTarget?.kind === (key === 'defaultCharset' ? 'charset' : 'collation')"
                      @update:open="setMysqlCharsetMenuOpen(row, key === 'defaultCharset' ? 'charset' : 'collation', $event)"
                    >
                      <PopoverTrigger as-child>
                        <button type="button" class="flex h-6 w-full min-w-0 items-center gap-1 truncate rounded px-1 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground" :title="columnLabel(key)" data-database-charset-trigger @click.stop @dblclick.stop>
                          <span class="truncate">{{ displayValue(row, key) || "—" }}</span>
                          <ChevronDown class="h-3 w-3 shrink-0 opacity-60" />
                        </button>
                      </PopoverTrigger>
                      <PopoverContent align="start" class="w-64 p-1" @click.stop @dblclick.stop>
                        <div class="px-2 py-1.5 text-xs font-medium text-foreground">{{ columnLabel(key) }}</div>
                        <div v-if="mysqlCharsetMetadataLoading" class="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground">
                          <Loader2 class="h-3.5 w-3.5 animate-spin" />
                          {{ t("common.loading") }}
                        </div>
                        <div v-else-if="mysqlCharsetMetadataError" class="space-y-2 px-2 py-2 text-xs text-destructive">
                          <p class="whitespace-normal leading-4">{{ mysqlCharsetMetadataError }}</p>
                          <Button variant="outline" size="sm" class="h-7 w-full text-xs" @click="loadMysqlCharsetMetadata(true)">{{ t("objects.engineLoadRetry") }}</Button>
                        </div>
                        <div v-else class="max-h-64 overflow-auto">
                          <template v-if="key === 'defaultCharset'">
                            <button v-for="charset in mysqlCharsetOptions" :key="charset" type="button" class="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-accent" :data-database-charset-option="charset" @click="selectMysqlDatabaseCharset(row, charset)">
                              <Check v-if="(row.defaultCharset || '').toLowerCase() === charset.toLowerCase()" class="h-3.5 w-3.5 shrink-0 text-primary" />
                              <span v-else class="h-3.5 w-3.5 shrink-0" />
                              <span class="truncate">{{ charset }}</span>
                            </button>
                          </template>
                          <template v-else>
                            <button
                              v-for="collation in mysqlCollationOptionsForCharset(row.defaultCharset || '')"
                              :key="collation"
                              type="button"
                              class="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-accent"
                              :data-database-collation-option="collation"
                              @click="selectMysqlDatabaseCollation(row, collation)"
                            >
                              <Check v-if="(row.defaultCollation || '').toLowerCase() === collation.toLowerCase()" class="h-3.5 w-3.5 shrink-0 text-primary" />
                              <span v-else class="h-3.5 w-3.5 shrink-0" />
                              <span class="truncate">{{ collation }}</span>
                            </button>
                          </template>
                        </div>
                      </PopoverContent>
                    </Popover>
                    <template v-else>
                      <Database v-if="key === 'name'" class="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      {{ displayValue(row, key) || "-" }}
                    </template>
                  </div>
                </div>
              </CustomContextMenu>
            </div>
          </template>
        </RecycleScroller>
      </div>
      <div v-else ref="gridContainerRef" class="min-h-0 flex-1" :class="isCompactView ? 'p-1' : 'p-3'">
        <RecycleScroller :ref="setGridScroller" class="dbx-workspace-scrollbar h-full" data-database-browser-scroller="grid" :items="gridRows" :item-size="gridRowHeight" :buffer="600" :skip-hover="true" key-field="key" @scroll.passive="onGridScroll">
          <template #default="{ item: gridRow }">
            <div class="grid items-stretch" :style="{ gridTemplateColumns: `repeat(${gridColumns}, minmax(0, 1fr))`, columnGap: `${gridGap}px`, height: `${gridRowHeight - gridGap}px` }">
              <div
                v-for="row in gridRow.cards"
                :key="row.name"
                data-database-card
                tabindex="0"
                :class="
                  isCompactView
                    ? 'dbx-object-compact-name flex h-full min-w-0 cursor-pointer items-center gap-1 rounded border bg-card px-1.5 outline-none transition-all hover:border-primary/40 hover:bg-accent/40 focus-visible:border-primary'
                    : 'flex h-full min-h-0 min-w-0 cursor-pointer flex-col items-center gap-[4px] rounded-lg border bg-card p-[12px] text-center outline-none transition-all hover:border-primary/40 hover:shadow-sm focus-visible:border-primary'
                "
                @dblclick="openDatabase(row.name)"
                @keydown.enter.prevent="openDatabase(row.name)"
              >
                <CustomContextMenu :items="() => databaseContextMenuItems(row)" v-slot="{ onContextMenu }">
                  <div class="contents" @contextmenu="onContextMenu">
                    <template v-if="isCompactView">
                      <Database class="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                      <span class="min-w-0 truncate font-medium text-foreground" :title="row.name">{{ row.name }}</span>
                    </template>
                    <template v-else>
                      <div class="flex h-[44px] w-11 shrink-0 items-center justify-center rounded-full bg-emerald-500/10 shadow-sm"><Database class="h-6 w-6 text-emerald-600 dark:text-emerald-400" /></div>
                      <span class="dbx-object-card-name w-full shrink-0 truncate font-medium text-foreground" :title="row.name">{{ row.name }}</span>
                      <div class="dbx-object-card-detail w-full shrink-0 truncate text-muted-foreground" :class="{ 'dbx-object-timestamp': row.sizeBytes != null }" :title="formatObjectBrowserBytes(row.sizeBytes)">{{ row.sizeBytes == null ? "\u00A0" : formatObjectBrowserBytes(row.sizeBytes) }}</div>
                      <div v-if="hasCreatedAt" class="dbx-object-timestamp w-full shrink-0 truncate text-muted-foreground" :title="formatObjectBrowserTimestamp(row.createdAt)">{{ formatObjectBrowserTimestamp(row.createdAt) || "\u00A0" }}</div>
                      <div v-if="hasUpdatedAt" class="dbx-object-timestamp w-full shrink-0 truncate text-muted-foreground" :title="formatObjectBrowserTimestamp(row.updatedAt)">{{ formatObjectBrowserTimestamp(row.updatedAt) || "\u00A0" }}</div>
                      <div v-if="hasComment" class="dbx-object-comment w-full shrink-0 truncate text-muted-foreground" :title="row.comment || ''">{{ row.comment || "\u00A0" }}</div>
                    </template>
                  </div>
                </CustomContextMenu>
              </div>
            </div>
          </template>
        </RecycleScroller>
      </div>
    </div>
    <DangerConfirmDialog
      v-model:open="showMysqlCharsetChangeConfirm"
      :title="t('databaseBrowser.charsetChangeTitle')"
      :message="t('databaseBrowser.charsetChangeMessage', { name: mysqlCharsetChangeLabel, charset: mysqlCharsetChangeTarget?.charset ?? '', collation: mysqlCharsetChangeTarget?.collation || '—' })"
      :sql="mysqlCharsetChangeSql"
      :loading="mysqlCharsetChangeExecuting"
      :confirm-label="t('databaseBrowser.charsetChangeConfirm')"
      @confirm="confirmMysqlDatabaseCharsetChange"
    />
    <SidebarMenuPreferencesDialog v-if="sidebarMenuPreferences" v-model:open="sidebarMenuPreferencesOpen" :scope="sidebarMenuPreferences.scope" :items="sidebarMenuPreferences.items" />
    <SidebarTreeRuntimeHost
      ref="sidebarRuntimeHost"
      :node="sidebarRuntimeNode"
      :depth="0"
      @open-danger-dialog="openSidebarDangerDialog"
      @open-data="openDatabaseFromSidebar"
      @open-ddl="openDatabaseFromSidebar"
      @open-database-ddl="openSidebarDatabaseDdl"
      @peek-structure="openSidebarTableStructure"
      @open-dialog-controller="sidebarDialogController = $event"
    />
    <DatabaseDdlDialog v-if="databaseDdlTarget" v-model:open="databaseDdlOpen" :connection-id="connection.id" :database="databaseDdlTarget.database" :catalog="databaseDdlTarget.catalog" :schema="databaseDdlTarget.schema" />
    <SidebarTreeItemDialogs v-if="sidebarDialogController" :controller="sidebarDialogController" @closed="sidebarDialogController = null" />
    <TableStructurePeekDialog
      v-if="tableStructureTarget"
      :table-name="tableStructureTarget.objectName || tableStructureTarget.label"
      :schema="tableStructureTarget.schema"
      :columns="tableStructureColumns"
      :loading="tableStructureLoading"
      :error="tableStructureError"
      :database-type="connection.db_type"
      :insert-enabled="false"
      @close="closeTableStructurePeek"
    />
  </section>
</template>

<style scoped>
/* The scroller stays viewport-wide so its vertical scrollbar remains visible;
   rows wider than the viewport scroll horizontally inside it. */
.database-browser-scroller {
  overflow-x: auto;
}

.database-browser-scroller :deep(.vue-recycle-scroller__item-wrapper) {
  min-width: var(--dbx-database-grid-min-width, 0px);
}
</style>
