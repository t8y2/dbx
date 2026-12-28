<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { GripVertical, KeyRound, Loader2, Maximize2, Minus, X } from "@lucide/vue";
import { useI18n } from "vue-i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSqlHighlighter } from "@/composables/useSqlHighlighter";
import { canFullHighlightTextContent } from "@/lib/common/textContentSearch";
import { formatMetadataColumnTypeLabel } from "@/lib/dataGrid/dataGridColumnType";
import { getTableMetadataCapabilities } from "@/lib/table/tableMetadataCapabilities";
import { useConnectionStore } from "@/stores/connectionStore";
import type { ObjectMetadataRequest } from "@/lib/metadata/objectMetadataCache";
import TableStructurePeekFacet from "./TableStructurePeekFacet.vue";
import { STRUCTURE_PEEK_MAX_Z_INDEX, STRUCTURE_PEEK_MIN_HEIGHT, STRUCTURE_PEEK_MIN_WIDTH, centeredStructurePeekRect, clampStructurePeekRect, defaultStructurePeekSize, resizeStructurePeekRect, type StructurePeekResizeEdge } from "@/lib/editor/structurePeekPanel";
import { tableColumnDefaultDisplayValue } from "@/lib/table/tableColumnDefaultPresentation";
import { filterObjectBrowserTableColumns, sortObjectBrowserTableColumns, type ObjectBrowserTableColumnSort, type ObjectBrowserTableColumnSortKey } from "@/lib/table/objectBrowserTableInfo";
import type { ColumnInfo, DatabaseType } from "@/types/database";

export type TableStructurePeekInsertKind = "identifier" | "raw";

defineOptions({ name: "TableStructurePeekDialog" });

const props = defineProps<{
  tableName: string;
  tableComment?: string | null;
  schema?: string;
  columns: ColumnInfo[];
  metadataRequest?: ObjectMetadataRequest;
  ddl?: string;
  loading: boolean;
  error?: string;
  zIndex?: number;
  /** 0-based index among open panels; used only for initial cascade placement. */
  cascadeIndex?: number;
  /**
   * Whether cells can be inserted into a query editor. Callers without an editor
   * cursor (for example the sidebar) turn this off so no insertion affordance is
   * advertised.
   */
  insertEnabled?: boolean;
  /** Enables display-only type spelling normalization (PostgreSQL udt names). */
  databaseType?: string;
}>();

const emit = defineEmits<{
  insertValue: [value: string, kind: TableStructurePeekInsertKind];
  close: [];
  activate: [];
}>();

const { t } = useI18n();
const { highlight } = useSqlHighlighter();
const highlightedDdl = computed(() => {
  const ddl = props.ddl;
  if (!ddl || !canFullHighlightTextContent(ddl.length)) return null;
  // Shiki emits <br> for both LF and CRLF. Preserve the original breaks in
  // selectable text and encode CR so the HTML parser won't normalize it.
  const newlines = ddl.matchAll(/\r?\n/g);
  return highlight(ddl)
    .replaceAll("\r", "&#13;")
    .replaceAll("<br>", () => (newlines.next().value?.[0] === "\r\n" ? "&#13;\n" : "\n"));
});
const minimized = defineModel<boolean>("minimized", { default: false });
const collapsed = computed(() => Boolean(props.ddl && minimized.value));
const searchQuery = ref("");
const connectionStore = useConnectionStore();
const activeTab = ref<"columns" | "indexes" | "constraints" | "foreignKeys" | "triggers" | "ddl">("columns");
const metadataTabs = computed(() => {
  const request = props.metadataRequest;
  if (!request || props.ddl) return [];
  const capabilities = getTableMetadataCapabilities(props.databaseType as DatabaseType | undefined, { connectionType: connectionStore.getConfig(request.connectionId)?.db_type, exactIdentity: request.exactIdentity });
  return (
    [
      { value: "indexes", label: t("grid.tableInfoIndexes") },
      { value: "constraints", label: t("grid.tableInfoConstraints") },
      { value: "foreignKeys", label: t("grid.tableInfoForeignKeys") },
      { value: "triggers", label: t("grid.tableInfoTriggers") },
      { value: "ddl", label: "DDL" },
    ] as const
  ).filter(({ value }) => capabilities[value]);
});

const panelLeft = ref(0);
const panelTop = ref(0);
const panelWidth = ref(STRUCTURE_PEEK_MIN_WIDTH);
const panelHeight = ref(STRUCTURE_PEEK_MIN_HEIGHT);
const interacting = ref(false);

type InteractionMode = "move" | "resize";
let interactionMode: InteractionMode | null = null;
let resizeEdge: StructurePeekResizeEdge | null = null;
let dragPointerId: number | null = null;
let startClientX = 0;
let startClientY = 0;
let originLeft = 0;
let originTop = 0;
let originWidth = 0;
let originHeight = 0;

const title = computed(() => {
  const name = props.schema ? `${props.schema}.${props.tableName}` : props.tableName;
  const label = t("editor.structurePeek.title", { name });
  const comment = props.tableComment?.trim().replace(/\s+/g, " ");
  return comment ? `${label} — ${comment}` : label;
});

const filteredColumns = computed(() => filterObjectBrowserTableColumns(props.columns, searchQuery.value));

const columnSort = ref<ObjectBrowserTableColumnSort | null>(null);

const sortedColumns = computed(() => sortObjectBrowserTableColumns(filteredColumns.value, columnSort.value));

function toggleColumnSort(key: ObjectBrowserTableColumnSortKey) {
  columnSort.value = columnSort.value?.key === key ? (columnSort.value.direction === "asc" ? { key, direction: "desc" } : null) : { key, direction: "asc" };
}

function columnSortDirection(key: ObjectBrowserTableColumnSortKey): ObjectBrowserTableColumnSort["direction"] | undefined {
  return columnSort.value?.key === key ? columnSort.value.direction : undefined;
}

function columnSortIndicator(key: ObjectBrowserTableColumnSortKey): string {
  const direction = columnSortDirection(key);
  return direction === "asc" ? "▲" : direction === "desc" ? "▼" : "↕";
}

const panelStyle = computed(() => {
  const style: Record<string, string> = {
    left: `${panelLeft.value}px`,
    top: `${panelTop.value}px`,
    width: `${panelWidth.value}px`,
    height: collapsed.value ? "auto" : `${panelHeight.value}px`,
    zIndex: String(props.zIndex ?? STRUCTURE_PEEK_MAX_Z_INDEX),
  };
  if (interacting.value) style.transition = "none";
  return style;
});

const resizeEdges: StructurePeekResizeEdge[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];

function viewportSize() {
  return { width: window.innerWidth, height: window.innerHeight };
}

function applyRect(rect: { left: number; top: number; width: number; height: number }) {
  panelLeft.value = rect.left;
  panelTop.value = rect.top;
  panelWidth.value = rect.width;
  panelHeight.value = rect.height;
}

function initializeGeometry() {
  const { width: vw, height: vh } = viewportSize();
  const size = defaultStructurePeekSize(vw, vh);
  applyRect(centeredStructurePeekRect(size.width, size.height, vw, vh, props.cascadeIndex ?? 0));
}

function clampToViewport() {
  const { width: vw, height: vh } = viewportSize();
  applyRect(clampStructurePeekRect({ left: panelLeft.value, top: panelTop.value, width: panelWidth.value, height: panelHeight.value }, vw, vh));
}

function formatColumnType(column: ColumnInfo): string {
  return formatMetadataColumnTypeLabel({
    dataType: column.data_type,
    characterMaximumLength: column.character_maximum_length,
    numericPrecision: column.numeric_precision,
    numericScale: column.numeric_scale,
    databaseType: props.databaseType,
  });
}

function insertableValue(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function insertValue(value: string | null | undefined, kind: TableStructurePeekInsertKind) {
  const trimmed = insertableValue(value);
  if (!trimmed) return;
  emit("insertValue", trimmed, kind);
}

const insertEnabled = computed(() => props.insertEnabled !== false);

function insertableColumn(value: string | null | undefined): boolean {
  return insertEnabled.value && insertableValue(value) !== null;
}

function insertTitle(value: string | null | undefined): string | undefined {
  return insertableColumn(value) ? t("editor.structurePeek.doubleClickInsert") : undefined;
}

/**
 * Double-click belongs to the browser here: it selects the word under the
 * pointer so the value can be copied (⌘/Ctrl+C). Inserting moved to
 * ⌘/Ctrl+double-click so both gestures stay available on the same cell.
 */
function onCellDblClick(event: MouseEvent, value: string | null | undefined, kind: TableStructurePeekInsertKind) {
  if (!insertEnabled.value) return;
  if (!event.metaKey && !event.ctrlKey) return;
  event.preventDefault();
  insertValue(value, kind);
}

function closePanel() {
  emit("close");
}

function detachInteractionListeners() {
  window.removeEventListener("pointermove", onInteractionMove, true);
  window.removeEventListener("pointerup", onInteractionEnd, true);
  window.removeEventListener("pointercancel", onInteractionEnd, true);
}

function endInteraction() {
  interacting.value = false;
  interactionMode = null;
  resizeEdge = null;
  dragPointerId = null;
  detachInteractionListeners();
}

function onInteractionMove(event: PointerEvent) {
  if (!interactionMode) return;
  if (dragPointerId != null && event.pointerId !== dragPointerId) return;
  event.preventDefault();
  const { width: vw, height: vh } = viewportSize();
  const deltaX = event.clientX - startClientX;
  const deltaY = event.clientY - startClientY;

  if (interactionMode === "move") {
    applyRect(
      clampStructurePeekRect(
        {
          left: originLeft + deltaX,
          top: originTop + deltaY,
          width: originWidth,
          height: originHeight,
        },
        vw,
        vh,
      ),
    );
    return;
  }

  if (interactionMode === "resize" && resizeEdge) {
    applyRect(resizeStructurePeekRect({ left: originLeft, top: originTop, width: originWidth, height: originHeight }, resizeEdge, deltaX, deltaY, vw, vh));
  }
}

function onInteractionEnd(event: PointerEvent) {
  // Always tear down an active interaction. A mismatched pointerId (or a lost
  // pointerup after HMR) must not leave capture-phase preventDefault listeners
  // attached to window — that freezes clicks / context menus app-wide.
  if (!interactionMode && dragPointerId == null) return;
  if (dragPointerId != null && event.pointerId !== dragPointerId) {
    endInteraction();
    clampToViewport();
    return;
  }
  event.preventDefault();
  endInteraction();
  clampToViewport();
}

function beginInteraction(event: PointerEvent, mode: InteractionMode, edge: StructurePeekResizeEdge | null = null) {
  if (event.pointerType === "mouse" && event.button !== 0) return;

  event.preventDefault();
  event.stopPropagation();
  emit("activate");

  // Drop any previous interaction before arming a new one (HMR / missed pointerup).
  endInteraction();

  interacting.value = true;
  interactionMode = mode;
  resizeEdge = edge;
  dragPointerId = event.pointerId;
  startClientX = event.clientX;
  startClientY = event.clientY;
  originLeft = panelLeft.value;
  originTop = panelTop.value;
  originWidth = panelWidth.value;
  originHeight = panelHeight.value;
  window.addEventListener("pointermove", onInteractionMove, true);
  window.addEventListener("pointerup", onInteractionEnd, true);
  window.addEventListener("pointercancel", onInteractionEnd, true);

  try {
    (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId);
  } catch {
    // ignore
  }
}

function startDrag(event: PointerEvent) {
  const target = event.target;
  if (target instanceof Element && target.closest("[data-no-drag]")) return;
  beginInteraction(event, "move");
}

function startResize(event: PointerEvent, edge: StructurePeekResizeEdge) {
  beginInteraction(event, "resize", edge);
}

/**
 * Raise the panel to the front and nothing else: pointerdown must keep its
 * default action, otherwise the browser cannot start (or double-click extend) a
 * native text selection and panel text can never be copied. Inserting does not
 * need focus to stay in the editor — it resolves the last focused view.
 */
function onPanelActivate() {
  emit("activate");
}

function onWindowResize() {
  clampToViewport();
}

onMounted(() => {
  initializeGeometry();
  window.addEventListener("resize", onWindowResize);
});

onBeforeUnmount(() => {
  window.removeEventListener("resize", onWindowResize);
  endInteraction();
});

watch(
  () => [props.tableName, props.schema, props.metadataRequest, props.ddl] as const,
  () => {
    searchQuery.value = "";
    columnSort.value = null;
    activeTab.value = "columns";
  },
);
</script>

<template>
  <Teleport to="body">
    <div
      data-structure-peek-panel
      :data-pinned-sql-preview="props.ddl ? '' : undefined"
      role="dialog"
      aria-modal="false"
      :aria-label="title"
      class="dbx-structure-peek-panel fixed flex flex-col overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-xl ring-1 ring-border/60"
      :class="{ 'is-dragging': interacting }"
      :style="panelStyle"
      @pointerdown="onPanelActivate"
    >
      <div data-structure-peek-drag-chrome class="flex shrink-0 cursor-grab items-center gap-2 border-b border-border px-3 py-2 active:cursor-grabbing" @pointerdown="startDrag">
        <button
          type="button"
          data-drag-handle
          class="dbx-structure-peek-drag-handle inline-flex h-7 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
          :title="t('editor.structurePeek.drag')"
          :aria-label="t('editor.structurePeek.drag')"
          @pointerdown="startDrag"
        >
          <GripVertical class="pointer-events-none h-4 w-4" />
        </button>
        <div class="min-w-0 flex-1 select-none">
          <div class="truncate text-sm font-medium" :title="title">{{ title }}</div>
          <div v-if="insertEnabled" class="truncate text-xs text-muted-foreground">{{ t("editor.structurePeek.hint") }}</div>
        </div>
        <Button
          v-if="props.ddl"
          type="button"
          variant="ghost"
          size="sm"
          data-no-drag
          class="h-7 w-7 shrink-0 p-0"
          :title="t(collapsed ? 'editor.structurePeek.restorePreview' : 'editor.structurePeek.minimizePreview')"
          :aria-label="t(collapsed ? 'editor.structurePeek.restorePreview' : 'editor.structurePeek.minimizePreview')"
          :aria-expanded="!collapsed"
          @pointerdown.stop
          @click="minimized = !minimized"
        >
          <Maximize2 v-if="collapsed" class="h-4 w-4" />
          <Minus v-else class="h-4 w-4" />
        </Button>
        <Button type="button" variant="ghost" size="sm" data-no-drag class="h-7 w-7 shrink-0 p-0" :title="t('common.close')" :aria-label="t('common.close')" @pointerdown.stop @click="closePanel">
          <X class="h-4 w-4" />
        </Button>
      </div>

      <div v-if="metadataTabs.length" role="group" :aria-label="t('editor.structurePeek.title', { name: title })" class="flex shrink-0 gap-1 overflow-x-auto border-b px-3 py-1" data-no-drag @pointerdown.stop="onPanelActivate">
        <Button :variant="activeTab === 'columns' ? 'secondary' : 'ghost'" size="sm" class="h-7 px-2 text-xs" :aria-pressed="activeTab === 'columns'" @click="activeTab = 'columns'">{{ t("grid.tableInfoColumns") }}</Button>
        <Button v-for="tab in metadataTabs" :key="tab.value" :variant="activeTab === tab.value ? 'secondary' : 'ghost'" size="sm" class="h-7 shrink-0 px-2 text-xs" :aria-pressed="activeTab === tab.value" @click="activeTab = tab.value">{{ tab.label }}</Button>
      </div>

      <div v-if="!props.ddl && activeTab === 'columns'" data-no-drag class="shrink-0 border-b border-border px-3 py-2" @pointerdown.stop="onPanelActivate">
        <Input v-model="searchQuery" class="h-8 text-xs" :placeholder="t('structureEditor.searchColumns')" :disabled="props.loading" />
      </div>

      <div v-show="!collapsed" data-no-drag class="dbx-structure-peek-body min-h-0 flex-1 overflow-auto" @pointerdown.stop="onPanelActivate">
        <pre v-if="props.ddl" class="m-0 cursor-text select-text px-4 py-3 font-mono text-xs leading-relaxed"><span v-if="highlightedDdl" v-html="highlightedDdl" /><template v-else>{{ props.ddl }}</template></pre>
        <TableStructurePeekFacet v-else-if="activeTab !== 'columns' && props.metadataRequest" :key="activeTab" :facet="activeTab" :request="props.metadataRequest" :database-type="props.databaseType" />
        <div v-else-if="props.loading" class="flex h-40 items-center justify-center">
          <Loader2 class="h-4 w-4 animate-spin text-muted-foreground" />
        </div>
        <div v-else-if="props.error" class="p-4 text-xs text-destructive">{{ props.error }}</div>
        <div v-else-if="filteredColumns.length === 0" class="p-6 text-center text-xs text-muted-foreground">
          {{ searchQuery.trim() ? t("grid.tableInfoNoResults") : t("editor.structurePeek.empty") }}
        </div>
        <table v-else class="w-full text-xs">
          <thead class="sticky top-0 z-10 bg-muted text-muted-foreground">
            <tr class="border-b">
              <th class="w-8 px-3 py-2 text-left font-medium text-nowrap">#</th>
              <th class="px-3 py-2 text-left font-medium text-nowrap" :aria-sort="columnSortDirection('name') === 'asc' ? 'ascending' : columnSortDirection('name') === 'desc' ? 'descending' : 'none'">
                <button type="button" class="inline-flex items-center gap-1 cursor-pointer select-none" @click.stop="toggleColumnSort('name')">
                  {{ t("grid.columnName") }} <span class="text-[10px]">{{ columnSortIndicator("name") }}</span>
                </button>
              </th>
              <th class="px-3 py-2 text-left font-medium text-nowrap" :aria-sort="columnSortDirection('dataType') === 'asc' ? 'ascending' : columnSortDirection('dataType') === 'desc' ? 'descending' : 'none'">
                <button type="button" class="inline-flex items-center gap-1 cursor-pointer select-none" @click.stop="toggleColumnSort('dataType')">
                  {{ t("grid.columnType") }} <span class="text-[10px]">{{ columnSortIndicator("dataType") }}</span>
                </button>
              </th>
              <th class="px-3 py-2 text-left font-medium text-nowrap" :aria-sort="columnSortDirection('nullable') === 'asc' ? 'ascending' : columnSortDirection('nullable') === 'desc' ? 'descending' : 'none'">
                <button type="button" class="inline-flex items-center gap-1 cursor-pointer select-none" @click.stop="toggleColumnSort('nullable')">
                  {{ t("grid.tableInfoNullable") }} <span class="text-[10px]">{{ columnSortIndicator("nullable") }}</span>
                </button>
              </th>
              <th class="px-3 py-2 text-left font-medium text-nowrap" :aria-sort="columnSortDirection('defaultValue') === 'asc' ? 'ascending' : columnSortDirection('defaultValue') === 'desc' ? 'descending' : 'none'">
                <button type="button" class="inline-flex items-center gap-1 cursor-pointer select-none" @click.stop="toggleColumnSort('defaultValue')">
                  {{ t("structureEditor.defaultValue") }} <span class="text-[10px]">{{ columnSortIndicator("defaultValue") }}</span>
                </button>
              </th>
              <th class="px-3 py-2 text-left font-medium text-nowrap">{{ t("structureEditor.comment") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(column, index) in sortedColumns" :key="column.name" class="border-b hover:bg-muted/40">
              <td class="w-8 cursor-text select-text px-3 py-2 text-muted-foreground">{{ index + 1 }}</td>
              <td data-structure-peek-cell="name" class="cursor-text select-text px-3 py-2 font-medium" :title="insertTitle(column.name)" @dblclick.stop="onCellDblClick($event, column.name, 'identifier')">
                <span class="inline-flex items-center gap-1.5">
                  <KeyRound v-if="column.is_primary_key" class="h-3 w-3 text-amber-500" />
                  {{ column.name }}
                </span>
              </td>
              <td data-structure-peek-cell="dataType" class="cursor-text select-text px-3 py-2 font-mono text-[11px] text-muted-foreground" :title="insertTitle(formatColumnType(column))" @dblclick.stop="onCellDblClick($event, formatColumnType(column), 'raw')">
                {{ formatColumnType(column) }}
              </td>
              <td data-structure-peek-cell="nullable" class="cursor-text select-text px-3 py-2" :title="insertTitle(column.is_nullable ? 'YES' : 'NO')" @dblclick.stop="onCellDblClick($event, column.is_nullable ? 'YES' : 'NO', 'raw')">
                {{ column.is_nullable ? "YES" : "NO" }}
              </td>
              <td
                data-structure-peek-cell="defaultValue"
                class="max-w-48 cursor-text select-text px-3 py-2 font-mono text-[11px]"
                :class="{ 'text-muted-foreground/70': !insertableColumn(column.column_default) }"
                :title="insertTitle(column.column_default)"
                @dblclick.stop="onCellDblClick($event, column.column_default, 'raw')"
              >
                <span class="block truncate">{{ tableColumnDefaultDisplayValue(column.column_default) }}</span>
              </td>
              <td data-structure-peek-cell="comment" class="max-w-56 cursor-text select-text px-3 py-2 text-muted-foreground" :title="insertTitle(column.comment)" @dblclick.stop="onCellDblClick($event, column.comment, 'raw')">
                <span class="block truncate">{{ column.comment || "—" }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-for="edge in collapsed ? [] : resizeEdges" :key="edge" data-no-drag class="dbx-structure-peek-resize" :class="`dbx-structure-peek-resize--${edge}`" @pointerdown.stop="startResize($event, edge)" />
    </div>
  </Teleport>
</template>

<style scoped>
.dbx-structure-peek-panel.is-dragging {
  user-select: none;
}

/* Panel content is read-only text: double-click must select the word and
   drag-select must work so column names, default values and comments can be
   copied. The dragging rule above still wins while the panel is moved. */
.dbx-structure-peek-body {
  user-select: text;
  -webkit-user-select: text;
}

.dbx-structure-peek-drag-handle {
  cursor: grab;
  touch-action: none;
  user-select: none;
}

.dbx-structure-peek-panel.is-dragging .dbx-structure-peek-drag-handle {
  cursor: grabbing;
}

.dbx-structure-peek-resize {
  position: absolute;
  z-index: 20;
  touch-action: none;
}

.dbx-structure-peek-resize--n,
.dbx-structure-peek-resize--s {
  left: 6px;
  right: 6px;
  height: 6px;
  cursor: ns-resize;
}

.dbx-structure-peek-resize--e,
.dbx-structure-peek-resize--w {
  top: 6px;
  bottom: 6px;
  width: 6px;
  cursor: ew-resize;
}

.dbx-structure-peek-resize--n {
  top: -3px;
}

.dbx-structure-peek-resize--s {
  bottom: -3px;
}

.dbx-structure-peek-resize--e {
  right: -3px;
}

.dbx-structure-peek-resize--w {
  left: -3px;
}

.dbx-structure-peek-resize--ne,
.dbx-structure-peek-resize--nw,
.dbx-structure-peek-resize--se,
.dbx-structure-peek-resize--sw {
  width: 10px;
  height: 10px;
}

.dbx-structure-peek-resize--ne {
  top: -4px;
  right: -4px;
  cursor: nesw-resize;
}

.dbx-structure-peek-resize--nw {
  top: -4px;
  left: -4px;
  cursor: nwse-resize;
}

.dbx-structure-peek-resize--se {
  bottom: -4px;
  right: -4px;
  cursor: nwse-resize;
}

.dbx-structure-peek-resize--sw {
  bottom: -4px;
  left: -4px;
  cursor: nesw-resize;
}
</style>
